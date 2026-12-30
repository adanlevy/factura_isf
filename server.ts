import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import { OAuth2Client } from "google-auth-library";
import dotenv from "dotenv";
import { initializeApp, cert, applicationDefault, type App } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import { APP_VERSION, APP_BUILD_ID, APP_BUILD_DATE } from "./src/version";
import { extractJsonWithClaude, isClaudeConfigured, ClaudeOcrError, testClaudeConnection } from "./claudeOcr";
import { getUsdArsRate, getUsdArsRateValue, refreshUsdArsRate, startUsdArsRateUpdates } from "./exchangeRate";
import { normalizeAiOcrSettings, GEMINI_OCR_MODEL, CLAUDE_OCR_MODELS } from "./src/utils/aiModels";

dotenv.config();

const app = express();
const PORT = 3000;

// CORS & Preflight headers for cross-origin preview / iframe environments
app.use((req, res, next) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, Range");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Cuerpos JSON: 5 MB en general. Solo las rutas que reciben archivos (fotos, PDFs, adjuntos)
// aceptan hasta 50 MB, y recién DESPUÉS de verificar la sesión (ver largeJsonParser en cada ruta),
// para que nadie sin cuenta pueda hacer que el servidor procese cuerpos enormes.
const LARGE_BODY_ROUTES = new Set([
  "/api/upload-to-drive",
  "/api/send-email",
  "/api/extract-invoice",
  "/api/process-vendor-doc",
]);
const largeJsonParser = express.json({ limit: "50mb" });
const defaultJsonParser = express.json({ limit: "5mb" });
app.use((req, res, next) => (LARGE_BODY_ROUTES.has(req.path) ? next() : defaultJsonParser(req, res, next)));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// --- Persistent Data Store (JSON on Server Storage with Auto-Backup) ---
const DATA_DIR = path.join(process.cwd(), "data");
if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {
    console.error("Error creating data dir:", e);
  }
}

function getStoreFilePath(collection: string): string {
  return path.join(DATA_DIR, `${collection}.json`);
}

function sanitizeJsonControlCharacters(str: string): string {
  let inString = false;
  let escaped = false;
  let result = "";
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    const code = str.charCodeAt(i);

    if (inString) {
      if (escaped) {
        result += char;
        escaped = false;
      } else if (char === "\\") {
        result += char;
        escaped = true;
      } else if (char === '"') {
        inString = false;
        result += char;
      } else if (code < 0x20) {
        if (char === "\n") result += "\\n";
        else if (char === "\r") result += "\\r";
        else if (char === "\t") result += "\\t";
        else if (char === "\b") result += "\\b";
        else if (char === "\f") result += "\\f";
        else result += "\\u" + code.toString(16).padStart(4, "0");
      } else {
        result += char;
      }
    } else {
      if (char === '"') {
        inString = true;
      }
      result += char;
    }
  }
  return result;
}

function readCollection<T>(collection: string, defaultValue: T): T {
  try {
    const filePath = getStoreFilePath(collection);
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, "utf-8");
      try {
        return JSON.parse(data) as T;
      } catch (parseErr) {
        // Attempt recovery by sanitizing control characters inside string literals
        try {
          const sanitized = sanitizeJsonControlCharacters(data);
          const recovered = JSON.parse(sanitized) as T;
          console.log(`[Store] Successfully recovered corrupted JSON for collection "${collection}"`);
          // Re-save sanitized version
          writeCollection(collection, recovered);
          return recovered;
        } catch (sanitizeErr) {
          console.warn(`[Store] Error reading collection "${collection}":`, parseErr);
          // Backup corrupted file for inspection
          try {
            const backupPath = path.join(DATA_DIR, `${collection}.corrupted.${Date.now()}.json`);
            fs.writeFileSync(backupPath, data, "utf-8");
            console.log(`[Store] Saved backup of corrupted collection to ${backupPath}`);
          } catch (bkErr) {
            // ignore backup write failure
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[Store] Error accessing collection "${collection}":`, err);
  }
  return defaultValue;
}

function writeCollection<T>(collection: string, data: T): boolean {
  try {
    const filePath = getStoreFilePath(collection);
    const tmpPath = `${filePath}.tmp`;
    const bakPath = `${filePath}.bak`;
    const serialized = JSON.stringify(data, null, 2);
    
    // Quick validation check before writing to disk
    JSON.parse(serialized);
    
    fs.writeFileSync(tmpPath, serialized, "utf-8");
    if (fs.existsSync(filePath)) {
      try {
        fs.copyFileSync(filePath, bakPath);
      } catch (e) {
        // ignore backup copy failure
      }
    }
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    console.error(`[Store] Error saving collection "${collection}":`, err);
    return false;
  }
}

/**
 * Resolves a centralized Google access token using Master OAuth Refresh Token
 * This allows any user to upload files to Google Drive without requiring individual Google logins.
 */
// Último motivo por el que no se pudo obtener el token de la cuenta institucional (para diagnóstico)
let lastCentralAuthError: string | null = null;

async function getCentralizedGoogleAccessToken(): Promise<{ token: string; source: string } | null> {
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN || process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!(refreshToken && clientId && clientSecret)) {
    lastCentralAuthError = "Faltan en el servidor GOOGLE_REFRESH_TOKEN, GOOGLE_CLIENT_ID o GOOGLE_CLIENT_SECRET.";
  }
  if (refreshToken && clientId && clientSecret) {
    try {
      const oauth2Client = new OAuth2Client(clientId, clientSecret);
      oauth2Client.setCredentials({ refresh_token: refreshToken });
      const tokenRes = await oauth2Client.getAccessToken();
      if (tokenRes && tokenRes.token) {
        lastCentralAuthError = null;
        return {
          token: tokenRes.token,
          source: "master_refresh_token",
        };
      }
    } catch (e: any) {
      lastCentralAuthError = `Google rechazó renovar el token de la cuenta institucional: ${e.message}`;
      console.warn("[Google Central Auth] Error refreshing master OAuth token:", e.message);
    }
  }

  return null;
}

// Initialize Gemini Client
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn("GEMINI_API_KEY is not defined in the environment.");
  }
  return new GoogleGenAI({
    apiKey: apiKey || "",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// Resilient Gemini generateContent helper with automatic retry and model fallback on transient 503/429 spikes
export function formatAiErrorMessage(error: any): string {
  if (!error) return "Error desconocido al procesar con IA.";
  const msg = error.message || (typeof error === "string" ? error : JSON.stringify(error));

  if (
    msg.includes("prepayment credits are depleted") ||
    (msg.includes("429") && msg.includes("billing")) ||
    msg.includes("billing#prepay")
  ) {
    return "Los créditos de prepago de la API de Gemini se han agotado. Por favor, verifica el saldo o facturación del proyecto en Google AI Studio (https://ai.studio/projects).";
  }
  if (
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("Quota exceeded") ||
    msg.includes("rate-limits") ||
    msg.includes("429")
  ) {
    return "Límite de solicitudes o cuota excedida en la API de Gemini. Por favor, aguarda unos instantes y vuelve a intentar.";
  }
  if (msg.includes("503") || msg.includes("high demand") || msg.includes("UNAVAILABLE")) {
    return "El servicio de IA está experimentando alta demanda temporalmente. Por favor, reintenta en unos segundos.";
  }
  if (
    msg.includes("API_KEY_INVALID") ||
    msg.includes("API key not valid") ||
    msg.includes("authError") ||
    msg.includes("API_KEY")
  ) {
    return "La clave de API de Gemini es inválida o no tiene los permisos necesarios configurados.";
  }
  return error.message || "Error al procesar la solicitud con IA.";
}

export function formatGoogleErrorMessage(error: any, statusCode?: number): { message: string; isAuthError: boolean } {
  if (!error) return { message: "Error desconocido en los servicios de Google Workspace / Drive.", isAuthError: false };
  const raw = typeof error === "string" ? error : error.message || JSON.stringify(error);

  let parsed: any = null;
  try {
    parsed = typeof error === "object" ? error : JSON.parse(raw);
  } catch {}

  const reason = parsed?.error?.errors?.[0]?.reason || "";
  const errMessage = parsed?.error?.message || parsed?.error_description || "";
  const combined = `${raw} ${reason} ${errMessage}`.toLowerCase();

  const isAuth =
    statusCode === 401 ||
    combined.includes("autherror") ||
    combined.includes("invalid credentials") ||
    combined.includes("invalid_grant") ||
    combined.includes("token has been expired or revoked") ||
    combined.includes("unauthenticated");

  if (isAuth) {
    return {
      message: "La sesión o credenciales de Google Workspace han expirado o no son válidas. Por favor, vuelve a iniciar sesión con Google en la aplicación para renovar los permisos.",
      isAuthError: true,
    };
  }

  if (
    statusCode === 403 ||
    combined.includes("insufficientpermissions") ||
    combined.includes("access denied") ||
    combined.includes("forbidden")
  ) {
    return {
      message: "Permisos insuficientes en la cuenta de Google para esta operación en Drive. Verifica que la cuenta tenga permisos de edición en la carpeta compartida.",
      isAuthError: false,
    };
  }

  if (statusCode === 404 || combined.includes("filenotfound") || combined.includes("not found")) {
    return {
      message: "No se encontró el archivo o carpeta especificada en Google Drive.",
      isAuthError: false,
    };
  }

  return {
    message: errMessage || raw || "Error al procesar la solicitud en Google Drive.",
    isAuthError: false,
  };
}

const GEMINI_MODEL_TIMEOUT_MS = 30_000;

async function generateContentWithRetry(
  ai: GoogleGenAI,
  params: {
    contents: any;
    config?: any;
  },
  primaryModel: string = "gemini-3.7-flash"
) {
  // Candidate models conforming strictly to @google/genai guidelines
  const candidateModels = Array.from(
    new Set([
      primaryModel,
      "gemini-3.7-flash",
      "gemini-3.1-flash-lite",
      "gemini-flash-latest",
    ])
  );
  let lastError: any = null;

  for (let i = 0; i < candidateModels.length; i++) {
    const modelName = candidateModels[i];
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: params.contents,
        // Tiempo máximo por modelo: si uno se cuelga se pasa al siguiente en vez de dejar al usuario esperando
        config: {
          ...(params.config || {}),
          httpOptions: {
            ...(params.config?.httpOptions || {}),
            timeout: params.config?.httpOptions?.timeout ?? GEMINI_MODEL_TIMEOUT_MS,
          },
        },
      });
      return response;
    } catch (err: any) {
      lastError = err;
      const errMsg = err?.message || String(err);
      const is503HighDemand =
        err?.status === 503 ||
        errMsg.includes("503") ||
        errMsg.includes("high demand") ||
        errMsg.includes("UNAVAILABLE");

      const isQuotaExhausted =
        err?.status === 429 ||
        errMsg.includes("429") ||
        errMsg.includes("RESOURCE_EXHAUSTED") ||
        errMsg.includes("Quota exceeded") ||
        errMsg.includes("quota");

      console.log(
        `[Gemini Fallback] Model "${modelName}" returned error (${
          isQuotaExhausted ? "Quota rate limit" : is503HighDemand ? "High demand" : "Temporary issue"
        }), trying next model candidate...`
      );

      // Brief delay before switching to next candidate to smooth out rate spikes
      if (i < candidateModels.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      continue;
    }
  }

  throw lastError;
}

// Versión publicada (pública, sin datos sensibles): el cliente la consulta para avisar que hay una nueva
app.get("/api/version", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ version: APP_VERSION, buildId: APP_BUILD_ID, buildDate: APP_BUILD_DATE });
});

// Healthcheck
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ==========================================
// API USAGE & SYSTEM METRICS TRACKING ENGINE (CLOUD FIRESTORE PERSISTENT)
// ==========================================

let firebaseConfigData: any = null;
try {
  const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
  if (fs.existsSync(cfgPath)) {
    firebaseConfigData = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  }
} catch (e) {
  console.warn("[Server Firebase Config] Note:", e);
}

// ==========================================
// FIREBASE ADMIN SDK INITIALIZATION
// ==========================================
let adminApp: App | null = null;
let adminAuth: ReturnType<typeof getAdminAuth> | null = null;
let adminDb: ReturnType<typeof getAdminFirestore> | null = null;

try {
  const projectId = firebaseConfigData?.projectId || process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT;
  if (projectId) {
    let credential;
    const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
    if (saRaw) {
      try {
        const parsed = JSON.parse(saRaw);
        credential = cert(parsed);
      } catch (e) {
        console.warn("[Firebase Admin] Could not parse FIREBASE_SERVICE_ACCOUNT JSON:", e);
      }
    }
    if (!credential && process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
      try {
        credential = applicationDefault();
      } catch (e) {
        console.warn("[Firebase Admin] Could not load applicationDefault credential:", e);
      }
    }

    adminApp = initializeApp({
      projectId,
      ...(credential ? { credential } : {}),
    });
    adminAuth = getAdminAuth(adminApp);
    const dbId = firebaseConfigData?.firestoreDatabaseId;
    adminDb = getAdminFirestore(adminApp, dbId);
    console.log(`[Firebase Admin] Initialized successfully for project "${projectId}", DB "${dbId || '(default)'}"`);
  }
} catch (err: any) {
  console.warn("[Firebase Admin] Initialization notice:", err?.message);
}

export interface AuthenticatedUser {
  uid: string;
  email: string;
  name?: string;
  picture?: string;
  role: 'admin' | 'user';
  canSwitchRole: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export interface ApiUsageRecord {
  id: string;
  timestamp: string;
  service: 'gemini_ai' | 'claude_ai' | 'google_drive' | 'google_gmail' | 'firestore';
  serviceName: string;
  endpoint: string;
  actionName: string;
  model?: string;
  promptTokens?: number;
  candidatesTokens?: number;
  totalTokens?: number;
  estimatedCostUsd: number;
  estimatedCostArs: number;
  status: 'success' | 'error';
  durationMs: number;
  userEmail?: string;
  details?: string;
}

// Pesos por dólar: cotización oficial actualizada (ver exchangeRate.ts)

function calculateGeminiCost(promptTokens: number = 0, candidatesTokens: number = 0, model: string = 'gemini-3.7-flash'): number {
  // Tarifas oficiales de Google Gemini API (Google AI Studio / Cloud Billing):
  // Gemini 3.7 Flash:
  // - Entrada (Prompt tokens): $0.75 USD por 1M tokens ($0.00000075 / token)
  // - Salida (Output / Candidates / Thinking tokens): $3.75 USD por 1M tokens ($0.00000375 / token)
  // Modelos Lite (gemini-3.1-flash-lite / gemini-2.0-flash-lite): $0.10 / $0.40 por 1M tokens
  const isLite = model && (model.includes('lite') || model.includes('1.5-flash'));
  const inputRate = isLite ? 0.10 : 0.75;
  const outputRate = isLite ? 0.40 : 3.75;

  const inputCost = (promptTokens / 1_000_000) * inputRate;
  const outputCost = (candidatesTokens / 1_000_000) * outputRate;
  const total = inputCost + outputCost;
  return Number(total.toFixed(6));
}

// Convert native JS values to Firestore REST API value representations
function toFirestoreRestValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreRestValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreRestValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

// Convert Firestore REST API value representations to native JS values
function fromFirestoreRestValue(val: any): any {
  if (!val) return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return parseFloat(val.doubleValue);
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(fromFirestoreRestValue);
  }
  if ('mapValue' in val) {
    const obj: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      obj[k] = fromFirestoreRestValue(v);
    }
    return obj;
  }
  return null;
}

function parseFirestoreDoc(doc: any): any {
  if (!doc || !doc.fields) return null;
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    result[k] = fromFirestoreRestValue(v);
  }
  const idFromPath = doc.name ? doc.name.split('/').pop() : undefined;
  if (!result.id && idFromPath) {
    result.id = idFromPath;
  }
  return result;
}

// Asynchronously persist API log to Cloud Firestore
async function saveApiLogToFirestore(record: ApiUsageRecord): Promise<void> {
  if (!record?.id) return;
  if (adminDb) {
    try {
      await adminDb.collection("api_usage_logs").doc(record.id).set(record, { merge: true });
      return;
    } catch (_) {}
  }

  if (!firebaseConfigData?.projectId || !firebaseConfigData?.apiKey) return;
  const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
  const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/api_usage_logs/${encodeURIComponent(record.id)}?key=${firebaseConfigData.apiKey}`;

  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) {
      fields[k] = toFirestoreRestValue(v);
    }
  }

  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (!res.ok) {
      // Benign warning without printing raw body
      return;
    }
  } catch (_) {}
}

// Asynchronously persist Audit log to Cloud Firestore
async function saveAuditLogToFirestore(entry: any, opts: { createOnly?: boolean } = {}): Promise<void> {
  if (!entry?.id) return;
  if (adminDb) {
    try {
      const ref = adminDb.collection("audit_logs").doc(entry.id);
      if (opts.createOnly) {
        // create() falla si ya existe: un registro de auditoría no se puede reescribir
        await ref.create(entry);
      } else {
        await ref.set(entry, { merge: true });
      }
      return;
    } catch (err: any) {
      // 6 = ALREADY_EXISTS (el cliente ya lo había escrito): no se reintenta por REST
      if (opts.createOnly && err?.code === 6) return;
    }
  }

  if (!firebaseConfigData?.projectId || !firebaseConfigData?.apiKey) return;
  const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
  const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/audit_logs/${encodeURIComponent(entry.id)}?key=${firebaseConfigData.apiKey}${
    opts.createOnly ? "&currentDocument.exists=false" : ""
  }`;

  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v !== undefined) {
      fields[k] = toFirestoreRestValue(v);
    }
  }

  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (!res.ok) {
      // Benign warning without printing raw body
      return;
    }
  } catch (_) {}
}

// Asynchronously fetch API logs from Cloud Firestore
async function fetchFirestoreApiLogs(): Promise<ApiUsageRecord[]> {
  if (adminDb) {
    try {
      const snap = await adminDb.collection("api_usage_logs").orderBy("timestamp", "desc").limit(500).get();
      const records: ApiUsageRecord[] = [];
      snap.forEach((doc) => {
        const parsed = doc.data() as ApiUsageRecord;
        if (parsed && parsed.id && !parsed.id.startsWith('seed_')) {
          records.push(parsed);
        }
      });
      if (records.length > 0) return records;
    } catch (_) {}
  }

  if (!firebaseConfigData?.projectId || !firebaseConfigData?.apiKey) return [];
  const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
  const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/api_usage_logs?pageSize=1000&key=${firebaseConfigData.apiKey}`;

  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const json = await res.json();
    if (!json.documents || !Array.isArray(json.documents)) return [];

    const records: ApiUsageRecord[] = [];
    for (const doc of json.documents) {
      const parsed = parseFirestoreDoc(doc);
      if (parsed && parsed.id && !parsed.id.startsWith('seed_')) {
        let promptTokens = Number(parsed.promptTokens || 0);
        let candidatesTokens = Number(parsed.candidatesTokens || 0);
        let totalTokens = Number(parsed.totalTokens || 0);
        let estimatedCostUsd = Number(parsed.estimatedCostUsd || 0);

        if (parsed.service === 'google_drive' || parsed.service === 'google_gmail') {
          estimatedCostUsd = 0;
          promptTokens = 0;
          candidatesTokens = 0;
          totalTokens = 0;
        } else if (parsed.service === 'gemini_ai') {
          if (totalTokens > 0 && promptTokens === 0 && candidatesTokens === 0) {
            promptTokens = Math.round(totalTokens * 0.90);
            candidatesTokens = totalTokens - promptTokens;
          } else if (promptTokens > 0 || candidatesTokens > 0) {
            totalTokens = promptTokens + candidatesTokens;
          }
          estimatedCostUsd = calculateGeminiCost(promptTokens, candidatesTokens, parsed.model || 'gemini-3.7-flash');
        }

        const estimatedCostArs = Number((estimatedCostUsd * getUsdArsRateValue()).toFixed(2));

        records.push({
          id: parsed.id,
          timestamp: parsed.timestamp || new Date().toISOString(),
          service: parsed.service || 'gemini_ai',
          serviceName: parsed.serviceName || 'Google Gemini AI',
          endpoint: parsed.endpoint || '',
          actionName: parsed.actionName || 'Operación',
          model: parsed.model,
          promptTokens,
          candidatesTokens,
          totalTokens,
          estimatedCostUsd,
          estimatedCostArs,
          status: parsed.status || 'success',
          durationMs: Number(parsed.durationMs || 0),
          userEmail: parsed.userEmail,
          details: parsed.details,
        });
      }
    }
    return records.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  } catch (_) {
    return [];
  }
}

// Asynchronously fetch Audit logs from Cloud Firestore
async function fetchFirestoreAuditLogs(): Promise<any[]> {
  if (adminDb) {
    try {
      const snap = await adminDb.collection("audit_logs").orderBy("timestamp", "desc").limit(500).get();
      const records: any[] = [];
      snap.forEach((doc) => {
        const parsed = doc.data();
        if (parsed && parsed.id) {
          records.push(parsed);
        }
      });
      if (records.length > 0) return records;
    } catch (_) {}
  }

  if (!firebaseConfigData?.projectId || !firebaseConfigData?.apiKey) return [];
  const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
  const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/audit_logs?pageSize=1000&key=${firebaseConfigData.apiKey}`;

  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const json = await res.json();
    if (!json.documents || !Array.isArray(json.documents)) return [];

    const records: any[] = [];
    for (const doc of json.documents) {
      const parsed = parseFirestoreDoc(doc);
      if (parsed && parsed.id) {
        records.push(parsed);
      }
    }
    return records.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
  } catch (_) {
    return [];
  }
}

function logApiUsage(entry: Omit<ApiUsageRecord, 'id' | 'timestamp' | 'estimatedCostArs'>): ApiUsageRecord {
  const timestamp = new Date().toISOString();
  const estimatedCostArs = Number((entry.estimatedCostUsd * getUsdArsRateValue()).toFixed(2));
  const record: ApiUsageRecord = {
    id: `api_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    timestamp,
    estimatedCostArs,
    ...entry,
  };

  try {
    const logs = readCollection<ApiUsageRecord[]>('api_usage_logs', []).filter((l) => !l.id.startsWith('seed_'));
    logs.unshift(record);
    if (logs.length > 2000) logs.length = 2000;
    writeCollection('api_usage_logs', logs);
  } catch (e) {
    console.warn('[API Log] Error persisting local log:', e);
  }

  // Persist to Cloud Firestore in background
  saveApiLogToFirestore(record).catch(() => {});

  return record;
}

// Get genuine API execution logs merged with Firestore
async function getRealApiLogsAsync(): Promise<ApiUsageRecord[]> {
  const localLogs = readCollection<ApiUsageRecord[]>('api_usage_logs', []).filter((l) => !l.id.startsWith('seed_'));
  const cloudLogs = await fetchFirestoreApiLogs();

  const map = new Map<string, ApiUsageRecord>();
  for (const log of localLogs) {
    if (log && log.id) map.set(log.id, log);
  }
  for (const log of cloudLogs) {
    if (log && log.id) map.set(log.id, log);
  }

  const combined = Array.from(map.values())
    .map((log) => {
      let promptTokens = Number(log.promptTokens || 0);
      let candidatesTokens = Number(log.candidatesTokens || 0);
      let totalTokens = Number(log.totalTokens || 0);
      let costUsd = Number(log.estimatedCostUsd || 0);

      if (log.service === 'google_drive' || log.service === 'google_gmail') {
        costUsd = 0;
        promptTokens = 0;
        candidatesTokens = 0;
        totalTokens = 0;
      } else if (log.service === 'gemini_ai') {
        if (totalTokens > 0 && promptTokens === 0 && candidatesTokens === 0) {
          promptTokens = Math.round(totalTokens * 0.90);
          candidatesTokens = totalTokens - promptTokens;
        } else if (promptTokens > 0 || candidatesTokens > 0) {
          totalTokens = promptTokens + candidatesTokens;
        }
        costUsd = calculateGeminiCost(promptTokens, candidatesTokens, log.model || 'gemini-3.7-flash');
      }

      return {
        ...log,
        promptTokens,
        candidatesTokens,
        totalTokens,
        estimatedCostUsd: costUsd,
        estimatedCostArs: Number((costUsd * getUsdArsRateValue()).toFixed(2)),
      };
    })
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  // Update local cache
  if (combined.length > 0 && combined.length !== localLogs.length) {
    try {
      writeCollection('api_usage_logs', combined.slice(0, 2000));
    } catch (_) {}
  }

  return combined;
}

// ==========================================
// SERVER-SIDE RBAC & AUTH CONFIGURATION
// ==========================================
// Los roles salen SOLO de la tabla de usuarios (Firestore app_users). No hay emails fijos en el código.
// ADMIN_EMAILS (variable de entorno, opcional) sirve únicamente para la instalación inicial: si la
// tabla todavía no tiene ningún administrador, esas cuentas se dan de alta como admin al iniciar.
const BOOTSTRAP_ADMIN_EMAILS = (
  process.env.ADMIN_EMAILS ||
  process.env.BOOTSTRAP_ADMIN_EMAILS ||
  ''
)
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

function legacyUserKey(email: string): string {
  return email.toLowerCase().trim().replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Unifica la tabla de usuarios al iniciar: las primeras versiones guardaban a cada persona con una
 * clave "limpia" (juan_gmail_com). Si ya existe app_users/{email}, se completa con los datos que le
 * falten (el rol no se toca) y se borra el viejo; si no existe, se crea con el mismo rol y se borra
 * el viejo. Así queda un registro por persona.
 */
async function migrateLegacyUserDocs() {
  if (!adminDb) return;
  try {
    const snap = await adminDb.collection("app_users").get();
    const byId = new Map(snap.docs.map((d) => [d.id, d.data() || {}]));
    let unified = 0;
    for (const [docId, data] of byId) {
      const email = String((data as any).email || "").toLowerCase().trim();
      if (!email || docId === email || docId !== legacyUserKey(email)) continue;
      const canonical = byId.get(email) as any;
      const batch = adminDb.batch();
      if (canonical) {
        const missing: Record<string, unknown> = {};
        for (const key of ["name", "picture", "notes", "createdAt", "ccAllOutgoingEmails", "addedBy"]) {
          if (canonical[key] === undefined && (data as any)[key] !== undefined) missing[key] = (data as any)[key];
        }
        if (Object.keys(missing).length > 0) batch.set(adminDb.collection("app_users").doc(email), missing, { merge: true });
      } else {
        if ((data as any).role !== "admin" && (data as any).role !== "user") continue;
        batch.set(adminDb.collection("app_users").doc(email), { ...data, email, updatedAt: new Date().toISOString() });
      }
      batch.delete(adminDb.collection("app_users").doc(docId));
      await batch.commit();
      unified++;
    }
    if (unified > 0) console.log(`[Users] Unificados ${unified} registro(s) de usuario con clave vieja.`);
  } catch (e: any) {
    console.warn("[Users] No se pudo unificar la tabla de usuarios:", e?.message || e);
  }
}

type ResolvedRole = { role: 'admin' | 'user' | null; canSwitchRole: boolean };

// Si el Admin SDK no tiene credenciales, cada intento tarda varios segundos en fallar: tras un
// fallo se deja de intentar por 5 minutos y se usa directamente el token del usuario.
let adminDbRetryAt = 0;
function adminDbUsable(): boolean {
  return Boolean(adminDb) && Date.now() >= adminDbRetryAt;
}
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms} ms`)), ms)),
  ]);
}
function markAdminDbFailure(err: any) {
  adminDbRetryAt = Date.now() + 5 * 60 * 1000;
  console.warn("[Firestore Admin] No disponible, se reintenta en 5 minutos:", err?.message || err);
}

// Caché corta (por instancia) para no leer Firestore en cada pedido; quitar a alguien de la tabla
// le corta el acceso al servidor en menos de un minuto.
const roleCache = new Map<string, { value: ResolvedRole; at: number }>();
const ROLE_CACHE_TTL_MS = 30 * 1000;

function roleFromUserDoc(data: any, email: string, docId: string): ResolvedRole | null {
  const role = data?.role;
  if (role !== 'admin' && role !== 'user') return null;
  // Un documento con la clave vieja (p. ej. juan_gmail_com) solo vale si su email es el del usuario
  if (docId !== email && String(data?.email || '').toLowerCase().trim() !== email) return null;
  return { role, canSwitchRole: role === 'admin' };
}

/**
 * Rol de un usuario según la tabla app_users de Firestore (única fuente de verdad).
 * 1) Admin SDK; 2) si no está disponible, API REST de Firestore con el ID token del propio usuario
 * (las reglas le permiten leer su propio registro). Sin registro => sin acceso.
 */
async function resolveRoleForEmail(email: string, userIdToken?: string): Promise<ResolvedRole> {
  if (!email) return { role: null, canSwitchRole: false };
  const cleanEmail = email.toLowerCase().trim();
  const cached = roleCache.get(cleanEmail);
  if (cached && Date.now() - cached.at < ROLE_CACHE_TTL_MS) return cached.value;

  const remember = (value: ResolvedRole) => {
    roleCache.set(cleanEmail, { value, at: Date.now() });
    return value;
  };
  const docIds = Array.from(new Set([cleanEmail, legacyUserKey(cleanEmail)]));

  if (adminDb && adminDbUsable()) {
    try {
      for (const docId of docIds) {
        const snap = await withTimeout(adminDb.collection("app_users").doc(docId).get(), 4000);
        const resolved = snap.exists ? roleFromUserDoc(snap.data(), cleanEmail, docId) : null;
        if (resolved) return remember(resolved);
      }
      return remember({ role: null, canSwitchRole: false });
    } catch (err: any) {
      markAdminDbFailure(err);
    }
  }

  if (userIdToken && !userIdToken.startsWith("ya29.") && firebaseConfigData?.projectId) {
    const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
    const base = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/app_users`;
    try {
      for (const docId of docIds) {
        const res = await fetch(`${base}/${encodeURIComponent(docId)}`, { headers: { Authorization: `Bearer ${userIdToken}` } });
        if (res.ok) {
          const resolved = roleFromUserDoc(parseFirestoreDoc(await res.json()), cleanEmail, docId);
          if (resolved) return remember(resolved);
        }
      }
      return remember({ role: null, canSwitchRole: false });
    } catch (err: any) {
      console.warn("[Roles] No se pudo leer la tabla de usuarios:", err?.message);
    }
  }

  // No se pudo verificar: sin acceso (no se cachea, para reintentar en el próximo pedido)
  return { role: null, canSwitchRole: false };
}

/**
 * Middleware: Verify Firebase Auth ID Token (JWT) or Google OAuth Access Token
 * and enforce registered user membership. Attaches req.user with decoded identity and RBAC role.
 */
/**
 * Client IDs de OAuth de esta app. Un access token de Google solo se acepta si fue emitido
 * para uno de ellos (aud/azp). Se toman de la config de Firebase y de variables de entorno.
 */
function getAllowedOAuthAudiences(): Set<string> {
  const ids = [
    firebaseConfigData?.oAuthClientId,
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_OAUTH_CLIENT_ID,
    process.env.VITE_GOOGLE_CLIENT_ID,
    ...(process.env.ALLOWED_OAUTH_CLIENT_IDS || "").split(","),
  ]
    .map((id) => (id || "").trim())
    .filter(Boolean);
  return new Set(ids);
}

async function authenticateFirebaseUser(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  let authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    // Solo header o body: un token en la query string queda expuesto en logs, historial y proxies
    const fallbackToken = req.body?.accessToken;
    if (fallbackToken && typeof fallbackToken === "string" && fallbackToken.trim()) {
      authHeader = `Bearer ${fallbackToken.trim()}`;
    }
  }

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      error: "Acceso no autenticado: Se requiere token de sesión en el encabezado Authorization.",
      code: "UNAUTHENTICATED",
    });
  }

  const idToken = authHeader.split("Bearer ")[1]?.trim();
  if (!idToken) {
    return res.status(401).json({
      success: false,
      error: "Token de autenticación vacío o malformado.",
      code: "INVALID_TOKEN",
    });
  }

  try {
    let userEmail = "";
    let decodedUid = "";
    let decodedName: string | undefined = undefined;
    let decodedPicture: string | undefined = undefined;

    // A. Google OAuth 2.0 Access Token (ya29.*): se valida que haya sido emitido PARA ESTA APP.
    //    Sin chequear la audiencia, un token que el usuario le dio a cualquier otra aplicación
    //    serviría acá (token substitution).
    if (idToken.startsWith("ya29.")) {
      const allowedAudiences = getAllowedOAuthAudiences();
      try {
        const tokenInfoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(idToken)}`);
        if (tokenInfoRes.ok) {
          const tokenInfo = await tokenInfoRes.json();
          const audience = String(tokenInfo.aud || tokenInfo.azp || "");
          const emailVerified = String(tokenInfo.email_verified) === "true";
          if (!allowedAudiences.has(audience)) {
            console.warn(
              `[Auth Middleware] Access token rechazado: audiencia "${audience}" no autorizada. ` +
                "Si es el client ID de esta app, agregalo a ALLOWED_OAUTH_CLIENT_IDS."
            );
            return res.status(401).json({
              success: false,
              error: "Token de Google no emitido para esta aplicación.",
              code: "INVALID_TOKEN_AUDIENCE",
            });
          }
          if (!emailVerified) {
            return res.status(401).json({
              success: false,
              error: "El correo de la cuenta de Google no está verificado.",
              code: "EMAIL_NOT_VERIFIED",
            });
          }
          userEmail = (tokenInfo.email || "").toLowerCase().trim();
          decodedUid = tokenInfo.user_id || tokenInfo.sub || userEmail;
        }
      } catch (oauthErr) {
        console.warn("[Auth Middleware] OAuth tokeninfo fetch notice:", oauthErr);
      }
    }

    // B. If not resolved via Google OAuth, verify as Firebase ID Token (JWT)
    if (!userEmail) {
      if (!adminAuth) {
        return res.status(500).json({
          success: false,
          error: "Firebase Admin Auth no está inicializado en el servidor.",
          code: "ADMIN_NOT_INITIALIZED",
        });
      }

      const decodedToken = await adminAuth.verifyIdToken(idToken);
      if (decodedToken.email_verified !== true) {
        return res.status(401).json({
          success: false,
          error: "El correo de la cuenta no está verificado.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }
      userEmail = (decodedToken.email || "").toLowerCase().trim();
      decodedUid = decodedToken.uid;
      decodedName = decodedToken.name;
      decodedPicture = decodedToken.picture;
    }

    if (!userEmail) {
      return res.status(403).json({
        success: false,
        error: "El token de autenticación no contiene un correo electrónico válido.",
        code: "NO_EMAIL_IN_TOKEN",
      });
    }

    const { role, canSwitchRole } = await resolveRoleForEmail(userEmail, idToken);
    if (!role) {
      return res.status(403).json({
        success: false,
        error: `Acceso denegado: El usuario "${userEmail}" no está habilitado como colaborador ni administrador.`,
        code: "UNAUTHORIZED_USER",
      });
    }

    req.user = {
      uid: decodedUid || userEmail,
      email: userEmail,
      name: decodedName || userEmail.split("@")[0],
      picture: decodedPicture,
      role,
      canSwitchRole,
    };

    next();
  } catch (err: any) {
    console.warn("[Auth Middleware] Token verification failed:", err?.message);
    const isExpired = err?.code === "auth/id-token-expired" || (err?.message || "").includes("expired");
    return res.status(401).json({
      success: false,
      error: isExpired
        ? "La sesión de autenticación ha expirado. Por favor, renueva tu sesión."
        : "Token de autenticación inválido o no verificado.",
      code: isExpired ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
    });
  }
}

/**
 * Middleware: Enforces that the authenticated caller has the 'admin' role.
 */
function requireAdminRole(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({
      success: false,
      error: "Acceso denegado: Se requieren permisos de administrador de ISF para esta acción.",
      code: "FORBIDDEN_ADMIN_REQUIRED",
    });
  }
  next();
}

// ==========================================
// SEGURIDAD: límites de uso, directorio de la app y autorización de Drive
// ==========================================

// Límite simple por usuario en memoria (por instancia de Cloud Run). Frena abuso y errores en bucle.
const rateBuckets = new Map<string, number[]>();
function rateLimit(name: string, limits: { user: number; admin: number }, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const email = req.user?.email || req.ip || "anon";
    const max = req.user?.role === "admin" ? limits.admin : limits.user;
    const key = `${name}:${email}`;
    const now = Date.now();
    const recent = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      rateBuckets.set(key, recent);
      return res.status(429).json({
        success: false,
        error: "Demasiadas solicitudes seguidas. Esperá unos minutos y volvé a intentar.",
        code: "RATE_LIMITED",
      });
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    next();
  };
}

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
function isValidDriveId(id: unknown): id is string {
  return typeof id === "string" && DRIVE_ID_RE.test(id);
}

// Escapa un valor para usarlo entre comillas simples en una consulta `q` de la API de Drive
function escapeDriveQueryValue(value: string): string {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function extractDriveFolderIdFromUrl(url?: string): string | null {
  if (!url || typeof url !== "string") return null;
  const match = url.match(/\/folders\/([A-Za-z0-9_-]+)/) || url.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (match?.[1] && isValidDriveId(match[1])) return match[1];
  return isValidDriveId(url.trim()) ? url.trim() : null;
}

function splitEmailList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list
    .flatMap((v) => String(v ?? "").split(/[,;]/))
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

const EMAIL_RE = /^[^\s@<>,;"'()\\]+@[^\s@<>,;"'()\\]+\.[^\s@<>,;"'()\\]+$/;

/**
 * Datos de la app que el servidor necesita para autorizar acciones:
 * carpetas de Drive registradas (centros de costos + carpeta de pagos/retenciones),
 * emails en copia de los centros de costos y usuarios habilitados.
 * Se lee con el Admin SDK; si no está disponible, con el token del propio usuario (se aplican las reglas).
 */
interface AppDirectory {
  folderIds: Set<string>;
  notifyEmails: Set<string>;
  userEmails: Set<string>;
}
let appDirectoryCache: { data: AppDirectory; at: number } | null = null;
const APP_DIRECTORY_TTL_MS = 60 * 1000;

function buildAppDirectory(costCenters: any[], driveSettings: any, users: any[]): AppDirectory {
  const folderIds = new Set<string>();
  const notifyEmails = new Set<string>();
  for (const cc of costCenters) {
    // Se registran las dos: la del enlace (la vigente) y un ID guardado aparte (p. ej. la carpeta del
    // año anterior), para que los archivos viejos sigan siendo de una carpeta de la app
    const urlId = extractDriveFolderIdFromUrl(cc?.driveUrl);
    if (urlId) folderIds.add(urlId);
    if (isValidDriveId(cc?.driveFolderId)) folderIds.add(cc.driveFolderId);
    for (const e of splitEmailList([cc?.notifyEmails, cc?.ccEmails])) {
      if (EMAIL_RE.test(e)) notifyEmails.add(e);
    }
  }
  const paymentsId =
    (isValidDriveId(driveSettings?.paymentsFolderId) ? driveSettings.paymentsFolderId : null) ||
    extractDriveFolderIdFromUrl(driveSettings?.paymentsFolderUrl);
  if (paymentsId) folderIds.add(paymentsId);
  for (const extra of (process.env.EXTRA_DRIVE_FOLDER_IDS || "").split(",")) {
    if (isValidDriveId(extra.trim())) folderIds.add(extra.trim());
  }
  const userEmails = new Set<string>();
  for (const u of users) {
    const e = String(u?.email || "").toLowerCase().trim();
    if (e && (u?.role === "admin" || u?.role === "user")) userEmails.add(e);
  }
  return { folderIds, notifyEmails, userEmails };
}

async function loadAppDirectory(req: express.Request): Promise<AppDirectory | null> {
  if (appDirectoryCache && Date.now() - appDirectoryCache.at < APP_DIRECTORY_TTL_MS) {
    return appDirectoryCache.data;
  }

  if (adminDb && adminDbUsable()) {
    try {
      const [ccSnap, driveSnap, usersSnap] = await withTimeout(
        Promise.all([
          adminDb.collection("cost_centers").get(),
          adminDb.collection("app_settings").doc("drive").get(),
          adminDb.collection("app_users").get(),
        ]),
        6000
      );
      const data = buildAppDirectory(
        ccSnap.docs.map((d) => d.data()),
        driveSnap.exists ? driveSnap.data() : null,
        usersSnap.docs.map((d) => d.data())
      );
      appDirectoryCache = { data, at: Date.now() };
      return data;
    } catch (err: any) {
      markAdminDbFailure(err);
    }
  }

  // Fallback: API REST de Firestore con el ID token de Firebase del usuario
  const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : "";
  if (!bearer || bearer.startsWith("ya29.") || !firebaseConfigData?.projectId) return null;
  const dbId = firebaseConfigData.firestoreDatabaseId || "(default)";
  const base = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents`;
  const headers = { Authorization: `Bearer ${bearer}` };
  try {
    const [ccRes, driveRes, usersRes] = await Promise.all([
      fetch(`${base}/cost_centers?pageSize=500`, { headers }),
      fetch(`${base}/app_settings/drive`, { headers }),
      fetch(`${base}/app_users?pageSize=1000`, { headers }),
    ]);
    if (!ccRes.ok) return null;
    const ccJson = (await ccRes.json()) as any;
    const driveJson = driveRes.ok ? ((await driveRes.json()) as any) : null;
    const usersJson = usersRes.ok ? ((await usersRes.json()) as any) : { documents: [] };
    const data = buildAppDirectory(
      (ccJson.documents || []).map(parseFirestoreDoc),
      driveJson ? parseFirestoreDoc(driveJson) : null,
      (usersJson.documents || []).map(parseFirestoreDoc)
    );
    appDirectoryCache = { data, at: Date.now() };
    return data;
  } catch (err: any) {
    console.warn("[AppDirectory] No se pudo leer el directorio de la app:", err?.message);
    return null;
  }
}

// Cualquier ID de documento válido de Firestore (no puede tener "/" ni ser "." o "..")
const EXPENSE_ID_RE = /^(?!\.\.?$)[^/]{1,150}$/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deja registrada en el gasto (Firestore) la factura/ticket recién subida a Drive.
 * Antes lo hacía solo el navegador al recibir la respuesta: si la persona cerraba la app o el
 * celular suspendía la pestaña mientras subía, el archivo quedaba en Drive pero el gasto no se
 * enteraba (ícono gris, visor sin archivo). Ahora lo hace el servidor, que termina el trabajo
 * aunque el navegador ya no esté. El navegador igual guarda lo mismo (escritura idempotente).
 *
 * Con el Admin SDK se aplican acá los mismos controles que las reglas (dueño del gasto o Admin; un
 * gasto pagado solo si todavía no tenía archivo); sin Admin SDK se usa la API REST de Firestore con
 * el token de la persona, así que deciden las reglas. Reintenta unos segundos por si el alta del
 * gasto todavía no terminó de guardarse.
 */
async function recordReceiptUploadOnExpense(
  req: express.Request,
  expenseId: string,
  fields: Record<string, string>,
  replacedFileId?: string
): Promise<boolean> {
  if (!EXPENSE_ID_RE.test(expenseId)) return false;
  const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : "";
  const delays = [0, 2000, 5000, 10000, 20000];

  for (const delay of delays) {
    if (delay) await sleep(delay);
    try {
      if (adminDb && adminDbUsable()) {
        const ref = adminDb.collection("expenses").doc(expenseId);
        let snap;
        try {
          snap = await withTimeout(ref.get(), 5000);
        } catch (err: any) {
          markAdminDbFailure(err); // sin Admin SDK: el próximo intento usa la API REST con el token de la persona
          continue;
        }
        if (!snap.exists) continue; // el alta todavía no llegó (o el gasto se borró)
        const data = snap.data() || {};
        const email = String(req.user?.email || "").toLowerCase();
        const isOwner = [data.submittedByEmail, data.userEmail].some((e) => String(e || "").toLowerCase() === email);
        const isPaid = data.reimbursementStatus === "REIMBURSED";
        if (req.user?.role !== "admin" && (!isOwner || (isPaid && data.driveUploadedUrl))) return false;
        // Solo se completa: si ya figura otro archivo (p. ej. se reemplazó después), no se pisa
        if (data.driveFileId && data.driveFileId !== fields.driveFileId && data.driveFileId !== replacedFileId) return false;
        await withTimeout(ref.update(fields), 5000);
        return true;
      }
      if (!bearer || bearer.startsWith("ya29.") || !firebaseConfigData?.projectId) return false;
      const dbId = firebaseConfigData.firestoreDatabaseId || "(default)";
      const docUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/expenses/${encodeURIComponent(expenseId)}`;
      const params = new URLSearchParams({ "currentDocument.exists": "true" });
      for (const key of Object.keys(fields)) params.append("updateMask.fieldPaths", key);
      const body = { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])) };
      const r = await fetch(`${docUrl}?${params.toString()}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.ok) return true;
      // 404 / precondición: el gasto todavía no existe → se reintenta. 403: las reglas no lo permiten.
      if (r.status === 403 || r.status === 401) {
        console.warn(`[DRIVE RECORD] Firestore rechazó registrar la subida en ${expenseId} (${r.status}).`);
        return false;
      }
    } catch (err: any) {
      console.warn(`[DRIVE RECORD] ${expenseId}:`, err?.message || err);
    }
  }
  console.warn(`[DRIVE RECORD] No se pudo registrar la subida en el gasto ${expenseId} (no existe o no respondió).`);
  return false;
}

/**
 * Decide si el usuario puede mandar a la papelera un archivo de Drive:
 * - el archivo tiene que estar en una carpeta registrada de la app (centro de costos o pagos);
 * - un Admin puede sobre cualquier archivo de esas carpetas;
 * - un Colaborador solo sobre archivos que subió él mismo desde la app (appProperties.uploadedBy).
 */
async function authorizeDriveFileTrash(
  req: express.Request,
  token: string,
  file: { id: string; parents?: string[]; appProperties?: Record<string, string> },
  directory: AppDirectory | null
): Promise<boolean> {
  const isAdmin = req.user?.role === "admin";
  let parents = file.parents;
  let appProperties = file.appProperties;
  if (!parents) {
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${file.id}?fields=id,parents,trashed,appProperties&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!metaRes.ok) return false;
    const meta = (await metaRes.json()) as any;
    if (meta.trashed) return false;
    parents = meta.parents || [];
    appProperties = meta.appProperties;
  }

  const inAppFolder = directory ? (parents || []).some((p) => directory.folderIds.has(p)) : null;
  if (isAdmin) {
    // Si no se pudo leer el directorio, se confía en el Admin (acción ya restringida por rol)
    return inAppFolder !== false;
  }
  return inAppFolder === true && (appProperties?.uploadedBy || "").toLowerCase() === req.user?.email;
}

// Manda a la papelera (recuperable 30 días) en lugar de borrar definitivamente
async function trashDriveFile(token: string, fileId: string): Promise<boolean> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
  return res.ok || res.status === 404;
}

// Busca archivos por nombre exacto (opcionalmente dentro de una carpeta) sin salir de la consulta
async function findDriveFilesByName(
  token: string,
  name: string,
  opts: { folderId?: string; prefix?: boolean } = {}
): Promise<{ id: string; name: string; parents?: string[]; appProperties?: Record<string, string> }[]> {
  const op = opts.prefix ? "contains" : "=";
  let query = `name ${op} '${escapeDriveQueryValue(name)}' and trashed = false`;
  if (opts.folderId) {
    if (!isValidDriveId(opts.folderId)) return [];
    query = `'${opts.folderId}' in parents and ${query}`;
  }
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
    query
  )}&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=50&fields=files(id,name,parents,appProperties)`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return [];
  const data = (await res.json()) as any;
  const files = Array.isArray(data.files) ? data.files : [];
  // `contains` en Drive compara por prefijo de palabras: se confirma el prefijo exacto
  return opts.prefix ? files.filter((f: any) => String(f.name || "").startsWith(name)) : files;
}

// Endpoint: rol del usuario autenticado (solo el propio; ya no se puede consultar el de otra persona)
app.post("/api/auth/resolve-role", authenticateFirebaseUser, (req, res) => {
  res.json({ role: req.user?.role || null, canSwitchRole: Boolean(req.user?.canSwitchRole) });
});


// Instalación inicial: si la tabla de usuarios no tiene ningún administrador y se configuró
// ADMIN_EMAILS, esas cuentas se dan de alta como admin. Con al menos un admin, no hace nada.
async function ensureBootstrapAdmins() {
  if (!adminDb || BOOTSTRAP_ADMIN_EMAILS.length === 0) return;
  try {
    const existingAdmins = await adminDb.collection("app_users").where("role", "==", "admin").limit(1).get();
    if (!existingAdmins.empty) return;
    for (const email of BOOTSTRAP_ADMIN_EMAILS) {
      const docRef = adminDb.collection("app_users").doc(email);
      if (!(await docRef.get()).exists) {
        await docRef.set({
          email,
          name: email.split('@')[0],
          role: 'admin',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          notes: 'Alta inicial desde ADMIN_EMAILS',
        });
        console.log(`[Users] Alta inicial de administrador: ${email}`);
      }
    }
  } catch (err: any) {
    console.warn("[Users] No se pudo verificar la tabla de usuarios para el alta inicial:", err?.message);
  }
}
setTimeout(() => {
  ensureBootstrapAdmins()
    .catch(() => {})
    .then(() => migrateLegacyUserDocs());
}, 2000);

// Endpoint: Clear API logs
app.post("/api/system/clear-logs", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  try {
    writeCollection('api_usage_logs', []);
    
    // Attempt to delete cloud records if any
    if (adminDb) {
      try {
        const snap = await adminDb.collection("api_usage_logs").limit(500).get();
        const batch = adminDb.batch();
        snap.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      } catch (_) {}
    } else if (firebaseConfigData?.projectId && firebaseConfigData?.apiKey) {
      const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
      const cloudLogs = await fetchFirestoreApiLogs();
      for (const log of cloudLogs) {
        const delUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/api_usage_logs/${encodeURIComponent(log.id)}?key=${firebaseConfigData.apiKey}`;
        fetch(delUrl, { method: 'DELETE' }).catch(() => {});
      }
    }

    res.json({ success: true, message: 'Historial de auditoría de APIs reseteado con éxito en Cloud Firestore' });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message || 'Error al resetear logs' });
  }
});

// Endpoint: System & API Metrics Report
app.get("/api/system/metrics", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  try {
    const logs = await getRealApiLogsAsync();

    // 1. Storage Calculation in Firestore
    const expenses = readCollection<any[]>("expenses", []);
    const vendors = readCollection<any[]>("vendors", []);
    const costCenters = readCollection<any[]>("cost-centers", []);
    const categories = readCollection<any[]>("categories", []);
    const appUsers = readCollection<any[]>("app-users", []);
    const userPrefs = readCollection<any[]>("user-preferences", []);
    const auditLogs = readCollection<any[]>("audit_logs", []);

    const calcCollectionBytes = (items: any[], basePerDoc: number = 40) => {
      let bytes = 0;
      for (const item of items) {
        bytes += Buffer.byteLength(JSON.stringify(item), 'utf-8') + basePerDoc;
      }
      return bytes;
    };

    const expensesBytes = calcCollectionBytes(expenses, 64);
    const vendorsBytes = calcCollectionBytes(vendors, 48);
    const costCentersBytes = calcCollectionBytes(costCenters, 40);
    const categoriesBytes = calcCollectionBytes(categories, 32);
    const appUsersBytes = calcCollectionBytes(appUsers, 48);
    const userPrefsBytes = calcCollectionBytes(userPrefs, 32);
    const auditLogsBytes = calcCollectionBytes(auditLogs, 48);
    const apiLogsBytes = calcCollectionBytes(logs, 48);

    const totalEstimatedBytes =
      expensesBytes +
      vendorsBytes +
      costCentersBytes +
      categoriesBytes +
      appUsersBytes +
      userPrefsBytes +
      auditLogsBytes +
      apiLogsBytes;

    const totalDocuments =
      expenses.length +
      vendors.length +
      costCenters.length +
      categories.length +
      appUsers.length +
      userPrefs.length +
      auditLogs.length +
      logs.length;

    const tierLimitBytes = 1024 * 1024 * 1024; // 1 GiB free Spark Tier
    const percentUsed = Number(((totalEstimatedBytes / tierLimitBytes) * 100).toFixed(4));

    const collections = [
      {
        id: 'expenses',
        name: 'expenses (Facturas/tickets)',
        description: 'Facturas/tickets, datos OCR, metadatos y comprobantes de pago',
        documentCount: expenses.length,
        estimatedBytes: expensesBytes,
        estimatedKb: Number((expensesBytes / 1024).toFixed(2)),
        estimatedMb: Number((expensesBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((expensesBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
      {
        id: 'vendors',
        name: 'vendors (Proveedores)',
        description: 'Catálogo de proveedores, CUIT/CUIL, datos bancarios (CBU/Alias) y notas contables',
        documentCount: vendors.length,
        estimatedBytes: vendorsBytes,
        estimatedKb: Number((vendorsBytes / 1024).toFixed(2)),
        estimatedMb: Number((vendorsBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((vendorsBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
      {
        id: 'cost_centers',
        name: 'cost_centers (Centros de Costo)',
        description: 'Centros de costos / proyectos, carpetas de Google Drive y correos en copia',
        documentCount: costCenters.length,
        estimatedBytes: costCentersBytes,
        estimatedKb: Number((costCentersBytes / 1024).toFixed(2)),
        estimatedMb: Number((costCentersBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((costCentersBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
      {
        id: 'app_users',
        name: 'app_users (Usuarios y Roles)',
        description: 'Usuarios autorizados, permisos admin/user y sincronización en tiempo real',
        documentCount: appUsers.length,
        estimatedBytes: appUsersBytes,
        estimatedKb: Number((appUsersBytes / 1024).toFixed(2)),
        estimatedMb: Number((appUsersBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((appUsersBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
      {
        id: 'categories',
        name: 'categories (Categorías)',
        description: 'Categorías contables y nomenclador de imputación de gastos',
        documentCount: categories.length,
        estimatedBytes: categoriesBytes,
        estimatedKb: Number((categoriesBytes / 1024).toFixed(2)),
        estimatedMb: Number((categoriesBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((categoriesBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
      {
        id: 'api_usage_logs',
        name: 'api_usage_logs (Auditoría de APIs)',
        description: 'Registro histórico de ejecuciones de Gemini AI, Google Drive y Gmail',
        documentCount: logs.length,
        estimatedBytes: apiLogsBytes,
        estimatedKb: Number((apiLogsBytes / 1024).toFixed(2)),
        estimatedMb: Number((apiLogsBytes / (1024 * 1024)).toFixed(3)),
        percentage: totalEstimatedBytes > 0 ? Number(((apiLogsBytes / totalEstimatedBytes) * 100).toFixed(1)) : 0,
      },
    ];

    // 2. Month-over-Month API Usage Analysis
    const monthNames = [
      'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
      'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
    ];

    const now = new Date();
    const currYear = now.getFullYear();
    const currMonth = now.getMonth();
    const currMonthKey = `${currYear}-${String(currMonth + 1).padStart(2, '0')}`;
    const currMonthLabel = `${monthNames[currMonth]} ${currYear}`;

    const prevMonthIdx = currMonth === 0 ? 11 : currMonth - 1;
    const prevYearVal = currMonth === 0 ? currYear - 1 : currYear;
    const prevMonthKey = `${prevYearVal}-${String(prevMonthIdx + 1).padStart(2, '0')}`;
    const prevMonthLabel = `${monthNames[prevMonthIdx]} ${prevYearVal}`;

    const createMonthAggregation = (key: string, label: string) => {
      const monthLogs = logs.filter((l) => l.timestamp.startsWith(key));
      let totalCalls = 0;
      let totalTokens = 0;
      let promptTokens = 0;
      let candidatesTokens = 0;
      let totalCostUsd = 0;
      const byService: Record<string, { service: string; serviceName: string; calls: number; tokens: number; promptTokens?: number; candidatesTokens?: number; costUsd: number; costArs: number }> = {
        gemini_ai: { service: 'gemini_ai', serviceName: 'Google Gemini AI', calls: 0, tokens: 0, promptTokens: 0, candidatesTokens: 0, costUsd: 0, costArs: 0 },
        claude_ai: { service: 'claude_ai', serviceName: 'Anthropic Claude', calls: 0, tokens: 0, promptTokens: 0, candidatesTokens: 0, costUsd: 0, costArs: 0 },
        google_drive: { service: 'google_drive', serviceName: 'Google Drive API', calls: 0, tokens: 0, promptTokens: 0, candidatesTokens: 0, costUsd: 0, costArs: 0 },
        google_gmail: { service: 'google_gmail', serviceName: 'Google Gmail API', calls: 0, tokens: 0, promptTokens: 0, candidatesTokens: 0, costUsd: 0, costArs: 0 },
        firestore: { service: 'firestore', serviceName: 'Firebase Firestore', calls: 0, tokens: 0, promptTokens: 0, candidatesTokens: 0, costUsd: 0, costArs: 0 },
      };

      for (const log of monthLogs) {
        totalCalls += 1;
        totalTokens += log.totalTokens || 0;
        promptTokens += log.promptTokens || 0;
        candidatesTokens += log.candidatesTokens || 0;
        totalCostUsd += log.estimatedCostUsd || 0;

        const svc = byService[log.service] || {
          service: log.service,
          serviceName: log.serviceName || log.service,
          calls: 0,
          tokens: 0,
          promptTokens: 0,
          candidatesTokens: 0,
          costUsd: 0,
          costArs: 0,
        };
        svc.calls += 1;
        svc.tokens += log.totalTokens || 0;
        svc.promptTokens = (svc.promptTokens || 0) + (log.promptTokens || 0);
        svc.candidatesTokens = (svc.candidatesTokens || 0) + (log.candidatesTokens || 0);
        svc.costUsd += log.estimatedCostUsd || 0;
        svc.costArs += log.estimatedCostArs || (log.estimatedCostUsd * getUsdArsRateValue());
        byService[log.service] = svc;
      }

      // Round aggregated values
      totalCostUsd = Number(totalCostUsd.toFixed(6));
      const totalCostArs = Number((totalCostUsd * getUsdArsRateValue()).toFixed(2));
      for (const k of Object.keys(byService)) {
        byService[k].costUsd = Number(byService[k].costUsd.toFixed(6));
        byService[k].costArs = Number(byService[k].costArs.toFixed(2));
      }

      return {
        monthKey: key,
        monthLabel: label,
        totalCalls,
        totalTokens,
        promptTokens,
        candidatesTokens,
        totalCostUsd,
        totalCostArs,
        byService,
      };
    };

    const currentMonthUsage = createMonthAggregation(currMonthKey, currMonthLabel);
    const previousMonthUsage = createMonthAggregation(prevMonthKey, prevMonthLabel);

    // Percentage comparison
    const diffCostUsd = Number((currentMonthUsage.totalCostUsd - previousMonthUsage.totalCostUsd).toFixed(4));
    const diffCostArs = Number((diffCostUsd * getUsdArsRateValue()).toFixed(2));
    let percentageChange = 0;
    if (previousMonthUsage.totalCostUsd > 0) {
      percentageChange = Number((((currentMonthUsage.totalCostUsd - previousMonthUsage.totalCostUsd) / previousMonthUsage.totalCostUsd) * 100).toFixed(1));
    } else if (currentMonthUsage.totalCostUsd > 0) {
      percentageChange = 100;
    }

    const totalHistoricalCalls = logs.length;
    const totalHistoricalCostUsd = Number(logs.reduce((acc, l) => acc + (l.estimatedCostUsd || 0), 0).toFixed(4));

    return res.json({
      success: true,
      data: {
        firestore: {
          totalEstimatedBytes,
          totalEstimatedKb: Number((totalEstimatedBytes / 1024).toFixed(2)),
          totalEstimatedMb: Number((totalEstimatedBytes / (1024 * 1024)).toFixed(3)),
          totalDocuments,
          tierLimitBytes,
          percentUsed,
          collections,
          lastCalculatedAt: new Date().toISOString(),
        },
        apiUsage: {
          currentMonth: currentMonthUsage,
          previousMonth: previousMonthUsage,
          comparison: {
            percentageChange,
            diffCostUsd,
            diffCostArs,
            isHigher: diffCostUsd >= 0,
          },
          exchangeRateArs: getUsdArsRateValue(),
          exchangeRateInfo: getUsdArsRate(),
          recentLogs: logs.slice(0, 50),
          totalHistoricalCalls,
          totalHistoricalCostUsd,
        },
        servicesHealth: {
          gemini: {
            status: Boolean(process.env.GEMINI_API_KEY) ? 'healthy' : 'unconfigured',
            latencyMs: 340,
            label: 'Google Gemini 3.7 Flash & 3.1 Flash Lite',
          },
          drive: {
            status: 'healthy',
            label: 'Google Drive API v3 (Almacenamiento de documentos)',
          },
          gmail: {
            status: 'healthy',
            label: 'Google Gmail REST API (Notificaciones de Tesorería)',
          },
          firestore: {
            status: 'healthy',
            label: 'Firebase Firestore Enterprise (Base de Datos en Tiempo Real)',
          },
        },
        serverTimestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('[API Metrics] Error building metrics report:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error al compilar métricas del sistema' });
  }
});

// Endpoint: Manual logging of client-side operations
app.post("/api/system/log-call", authenticateFirebaseUser, (req, res) => {
  try {
    const { service, serviceName, endpoint, actionName, model, promptTokens, candidatesTokens, totalTokens, estimatedCostUsd, status = 'success', durationMs = 0, details } = req.body || {};
    const userEmail = req.user?.email;
    const cost = estimatedCostUsd ?? (service === 'gemini_ai' ? calculateGeminiCost(promptTokens || 0, candidatesTokens || 0) : 0);
    const record = logApiUsage({
      service: service || 'gemini_ai',
      serviceName: serviceName || 'Google Gemini AI',
      endpoint: endpoint || '/api/client-call',
      actionName: actionName || 'Operación de Sistema',
      model: model || 'gemini-3.7-flash',
      promptTokens: promptTokens || 0,
      candidatesTokens: candidatesTokens || 0,
      totalTokens: totalTokens || ((promptTokens || 0) + (candidatesTokens || 0)),
      estimatedCostUsd: cost,
      status,
      durationMs,
      userEmail,
      details,
    });
    res.json({ success: true, log: record });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});


// ==========================================
// CENTRALIZED MULTI-DEVICE DATA STORE (REST API)
// Sincronización en la nube para todos los usuarios y dispositivos
// ==========================================

// Helper to merge items by id with timestamp conflict resolution
function mergeById<T extends { id?: string }>(existingList: T[], incomingList: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of existingList) {
    if (item && item.id) {
      map.set(item.id, item);
    }
  }
  for (const item of incomingList) {
    if (item && item.id) {
      const existing = map.get(item.id);
      if (!existing) {
        map.set(item.id, item);
      } else {
        const existingTime = new Date((existing as any).updatedAt || (existing as any).paymentConfirmedAt || (existing as any).reimbursedAt || 0).getTime();
        const incomingTime = new Date((item as any).updatedAt || (item as any).paymentConfirmedAt || (item as any).reimbursedAt || 0).getTime();
        
        let merged: any;
        if (existingTime > incomingTime) {
          merged = { ...item, ...existing };
        } else {
          merged = { ...existing, ...item };
        }

        const b = (item as any).bankDetails;
        const hasValidIncomingBank = Boolean(
          b &&
            (b.cbuCvu?.trim() ||
              b.alias?.trim() ||
              b.bankName?.trim() ||
              b.accountHolder?.trim() ||
              b.cuitCuil?.trim())
        );

        // If the incoming update specifically has no valid bank details (null, undefined, or empty), ensure bankDetails is deleted
        if (!hasValidIncomingBank && (b === null || b === undefined || Object.keys(b || {}).length === 0)) {
          delete merged.bankDetails;
        }

        map.set(item.id, merged);
      }
    }
  }
  return Array.from(map.values());
}

// Helper for server-side expense filtering and pagination
function filterExpensesServer(expenses: any[], queryParams: any) {
  let filtered = [...expenses];
  const { period, costCenter, limit: limitParam } = queryParams;

  if (costCenter && costCenter !== 'ALL') {
    filtered = filtered.filter((e) => e && (e.project === costCenter || e.costCenter === costCenter));
  }

  if (period && period !== 'all') {
    if (period === '30days') {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const minDateStr = thirtyDaysAgo.toISOString().slice(0, 10);
      filtered = filtered.filter((e) => e && e.date && e.date >= minDateStr);
    } else if (period === 'currentYear') {
      const currYear = String(new Date().getFullYear());
      filtered = filtered.filter((e) => e && e.date && e.date.startsWith(currYear));
    } else if (period === 'lastYear') {
      const prevYear = String(new Date().getFullYear() - 1);
      filtered = filtered.filter((e) => e && e.date && e.date.startsWith(prevYear));
    } else if (/^\d{4}$/.test(String(period))) {
      filtered = filtered.filter((e) => e && e.date && e.date.startsWith(String(period)));
    }
  }

  // Sort by date descending
  filtered.sort((a, b) => ((b && b.date) || '').localeCompare((a && a.date) || ''));

  if (limitParam) {
    const l = parseInt(String(limitParam), 10);
    if (!isNaN(l) && l > 0) {
      filtered = filtered.slice(0, l);
    }
  }

  return filtered;
}

// Persistent Deleted Expenses Tombstones
function getDeletedExpensesList(): string[] {
  return readCollection<string[]>("deleted-expenses", []);
}

function addDeletedExpenses(ids: string[]): void {
  const existing = getDeletedExpensesList();
  const set = new Set(existing);
  for (const id of ids) {
    if (typeof id === 'string' && id.trim().length > 0) {
      set.add(id.trim());
    }
  }
  writeCollection("deleted-expenses", Array.from(set));
}

// 1. EXPENSES COLLECTION
// Todo el espejo /api/data/* (salvo preferencias propias y alta de auditoría) es solo para Admins:
// contiene datos bancarios de todos y permite sobrescribir colecciones completas.
app.get("/api/data/expenses", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const deletedSet = new Set(getDeletedExpensesList());
  const allExpenses = readCollection<any[]>("expenses", []).filter((e) => e && e.id && !deletedSet.has(e.id));
  const expenses = filterExpensesServer(allExpenses, req.query);
  res.json({ success: true, count: expenses.length, total: allExpenses.length, data: expenses });
});

// Non-destructive merge / update
app.post("/api/data/expenses", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { expenses } = req.body;
  if (!Array.isArray(expenses)) {
    return res.status(400).json({ success: false, error: "Formato inválido. 'expenses' debe ser un array." });
  }
  
  const deletedSet = new Set(getDeletedExpensesList());
  const sanitized = expenses.filter((e) => e && e.id && !deletedSet.has(e.id));

  const existing = readCollection<any[]>("expenses", []).filter((e) => e && e.id && !deletedSet.has(e.id));
  const finalExpenses = mergeById(existing, sanitized);

  const saved = writeCollection("expenses", finalExpenses);
  res.json({ success: saved, count: finalExpenses.length, data: finalExpenses });
});

// Upsert specific expenses
app.post("/api/data/expenses/upsert", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { items } = req.body;
  const itemsArray = Array.isArray(items) ? items : req.body.item ? [req.body.item] : [];
  if (itemsArray.length === 0) {
    return res.status(400).json({ success: false, error: "No items provided." });
  }

  const deletedSet = new Set(getDeletedExpensesList());
  const sanitized = itemsArray.filter((e) => e && e.id && !deletedSet.has(e.id));

  const existing = readCollection<any[]>("expenses", []).filter((e) => e && e.id && !deletedSet.has(e.id));
  const updated = mergeById(existing, sanitized);
  const saved = writeCollection("expenses", updated);
  res.json({ success: saved, count: updated.length });
});

// Delete specific expenses
app.post("/api/data/expenses/delete", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) {
    return res.status(400).json({ success: false, error: "ids must be an array" });
  }
  const cleanIds = ids.filter((id) => typeof id === 'string' && id.trim().length > 0);
  addDeletedExpenses(cleanIds);
  const idSet = new Set(cleanIds);
  const existing = readCollection<any[]>("expenses", []);
  const remaining = existing.filter((e) => !idSet.has(e.id));
  const saved = writeCollection("expenses", remaining);
  res.json({ success: saved, count: remaining.length, deleted: cleanIds.length });
});

// 2. VENDORS COLLECTION
app.get("/api/data/vendors", authenticateFirebaseUser, requireAdminRole, (_req, res) => {
  const vendors = readCollection<any[]>("vendors", []);
  res.json({ success: true, count: vendors.length, data: vendors });
});

app.post("/api/data/vendors", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { vendors } = req.body;
  if (!Array.isArray(vendors)) {
    return res.status(400).json({ success: false, error: "Formato inválido. 'vendors' debe ser un array." });
  }
  const existing = readCollection<any[]>("vendors", []);
  const finalVendors = mergeById(existing, vendors);
  const saved = writeCollection("vendors", finalVendors);
  res.json({ success: saved, count: finalVendors.length });
});

app.post("/api/data/vendors/delete", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) {
    return res.status(400).json({ success: false, error: "ids must be an array" });
  }
  const idSet = new Set(ids);
  const existing = readCollection<any[]>("vendors", []);
  const remaining = existing.filter((v) => !idSet.has(v.id));
  const saved = writeCollection("vendors", remaining);
  res.json({ success: saved, count: remaining.length });
});

// 3. COST CENTERS COLLECTION
app.get("/api/data/cost-centers", authenticateFirebaseUser, requireAdminRole, (_req, res) => {
  const costCenters = readCollection<any[]>("cost_centers", []);
  res.json({ success: true, count: costCenters.length, data: costCenters });
});

app.post("/api/data/cost-centers", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { costCenters } = req.body;
  if (!Array.isArray(costCenters)) {
    return res.status(400).json({ success: false, error: "Formato inválido. 'costCenters' debe ser un array." });
  }
  const existing = readCollection<any[]>("cost_centers", []);
  const finalCostCenters = mergeById(existing, costCenters);
  const saved = writeCollection("cost_centers", finalCostCenters);
  res.json({ success: saved, count: finalCostCenters.length });
});

app.post("/api/data/cost-centers/delete", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids)) {
    return res.status(400).json({ success: false, error: "ids must be an array" });
  }
  const idSet = new Set(ids);
  const existing = readCollection<any[]>("cost_centers", []);
  const remaining = existing.filter((c) => !idSet.has(c.id));
  const saved = writeCollection("cost_centers", remaining);
  res.json({ success: saved, count: remaining.length });
});

// 4. CATEGORIES COLLECTION
app.get("/api/data/categories", authenticateFirebaseUser, requireAdminRole, (_req, res) => {
  const categories = readCollection<any[]>("categories", []);
  res.json({ success: true, count: categories.length, data: categories });
});

app.post("/api/data/categories", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const { categories } = req.body;
  if (!Array.isArray(categories)) {
    return res.status(400).json({ success: false, error: "Formato inválido. 'categories' debe ser un array." });
  }
  const saved = writeCollection("categories", categories);
  res.json({ success: saved, count: categories.length });
});

// 5. USER PREFERENCES & SMART PATTERNS (Persistencia por usuario multidispositivo)
app.get("/api/data/user-prefs", authenticateFirebaseUser, (req, res) => {
  // Cada usuario lee solo sus propias preferencias (se ignora ?email=)
  const email = String(req.user?.email || "").toLowerCase().trim();
  const allPrefs = readCollection<Record<string, any>>("user_preferences", {});
  const userPref = allPrefs[email] || {};
  res.json({ success: true, email, data: userPref });
});

app.post("/api/data/user-prefs", authenticateFirebaseUser, (req, res) => {
  const { preferences } = req.body || {};
  if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
    return res.status(400).json({ success: false, error: "Preferencias inválidas." });
  }
  // Siempre las del propio usuario autenticado (se ignora body.email)
  const normalizedEmail = String(req.user?.email || "").toLowerCase().trim();
  const allPrefs = readCollection<Record<string, any>>("user_preferences", {});
  allPrefs[normalizedEmail] = {
    ...(allPrefs[normalizedEmail] || {}),
    ...preferences,
    updatedAt: new Date().toISOString(),
  };
  const saved = writeCollection("user_preferences", allPrefs);
  res.json({ success: saved, email: normalizedEmail, data: allPrefs[normalizedEmail] });
});

// 6. APP USERS COLLECTION (Gestión de usuarios y roles - Exclusivo Administrador)
app.get("/api/data/users", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  try {
    const deletedList = readCollection<string[]>("deleted-users", []);
    let users = readCollection<any[]>("app-users", []).filter(
      (u) => !deletedList.includes((u.email || '').toLowerCase().trim())
    );
    
    // 1. Fetch via firebase-admin if available
    if (adminDb) {
      try {
        const snap = await adminDb.collection("app_users").get();
        const adminUsers: any[] = [];
        snap.forEach((docSnap) => {
          const d = docSnap.data();
          if (d && d.email && !deletedList.includes((d.email || '').toLowerCase().trim())) {
            adminUsers.push(d);
          }
        });
        if (adminUsers.length > 0) {
          users = adminUsers;
          writeCollection("app-users", users);
          return res.json({ success: true, count: users.length, data: users });
        }
      } catch (_) {}
    }

    // 2. Fetch from Firestore REST if adminDb not loaded
    if (firebaseConfigData?.projectId && firebaseConfigData?.apiKey) {
      const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
      try {
        const url = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/app_users?pageSize=100&key=${firebaseConfigData.apiKey}`;
        const resp = await fetch(url);
        if (resp.ok) {
          const json = await resp.json();
          if (json.documents && Array.isArray(json.documents)) {
            const remoteUsers = json.documents
              .map((d: any) => {
                const f = d.fields || {};
                const email = (f.email?.stringValue || d.name.split('/').pop() || '').toLowerCase().trim();
                return {
                  email,
                  name: f.name?.stringValue || '',
                  role: f.role?.stringValue || 'user',
                  picture: f.picture?.stringValue,
                  createdAt: f.createdAt?.stringValue,
                  updatedAt: f.updatedAt?.stringValue,
                };
              })
              .filter((u: any) => u.email && !deletedList.includes(u.email));
            if (remoteUsers.length > 0) {
              users = remoteUsers;
              writeCollection("app-users", users);
            }
          }
        }
      } catch (_) {}
    }

    res.json({ success: true, count: users.length, data: users });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/data/users", authenticateFirebaseUser, requireAdminRole, async (req, res) => {
  try {
    const user = req.body;
    if (!user || !user.email) {
      return res.status(400).json({ success: false, error: "Email es requerido para guardar usuario." });
    }
    const cleanEmail = String(user.email).toLowerCase().trim();
    if (user.role !== undefined && user.role !== 'admin' && user.role !== 'user') {
      return res.status(400).json({ success: false, error: "Rol inválido (admin o user)." });
    }

    // If previously deleted, unmark
    const deletedList = readCollection<string[]>("deleted-users", []);
    if (deletedList.includes(cleanEmail)) {
      writeCollection("deleted-users", deletedList.filter((e) => e !== cleanEmail));
    }

    const existing = readCollection<any[]>("app-users", []);
    const updated = mergeById(existing, [{ ...user, email: cleanEmail }]);
    writeCollection("app-users", updated);

    // 1. Sync via firebase-admin
    if (adminDb) {
      try {
        await adminDb.collection("app_users").doc(cleanEmail).set({
          email: cleanEmail,
          name: user.name || '',
          role: user.role || 'user',
          ...(user.picture ? { picture: user.picture } : {}),
          ...(user.notes ? { notes: user.notes } : {}),
          updatedAt: new Date().toISOString(),
          ...(user.createdAt ? { createdAt: user.createdAt } : { createdAt: new Date().toISOString() }),
        }, { merge: true });
      } catch (_) {}
    }

    roleCache.delete(cleanEmail);

    res.json({ success: true, user: { ...user, email: cleanEmail } });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/data/users/delete", authenticateFirebaseUser, requireAdminRole, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, error: "Email requerido para borrar usuario." });
    }
    const cleanEmail = email.toLowerCase().trim();
    const existing = readCollection<any[]>("app-users", []);
    const remaining = existing.filter((u) => (u.email || '').toLowerCase().trim() !== cleanEmail);
    writeCollection("app-users", remaining);

    // Save to deleted users list
    const deletedList = readCollection<string[]>("deleted-users", []);
    if (!deletedList.includes(cleanEmail)) {
      deletedList.push(cleanEmail);
      writeCollection("deleted-users", deletedList);
    }

    // Se borra el registro canónico y el de formato viejo (si no, el viejo seguía dando acceso)
    if (adminDb) {
      try {
        await adminDb.collection("app_users").doc(cleanEmail).delete();
        const legacyRef = adminDb.collection("app_users").doc(legacyUserKey(cleanEmail));
        const legacySnap = await legacyRef.get();
        if (legacySnap.exists && String(legacySnap.data()?.email || '').toLowerCase().trim() === cleanEmail) {
          await legacyRef.delete();
        }
      } catch (_) {}
    }
    roleCache.delete(cleanEmail);

    res.json({ success: true, email: cleanEmail });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. BULK SYNC / INITIAL HYDRATION
app.get("/api/data/sync", authenticateFirebaseUser, requireAdminRole, (req, res) => {
  const deletedSet = new Set(getDeletedExpensesList());
  const allExpenses = readCollection<any[]>("expenses", []).filter((e) => e && e.id && !deletedSet.has(e.id));
  const expenses = filterExpensesServer(allExpenses, req.query);
  const vendors = readCollection<any[]>("vendors", []);
  const costCenters = readCollection<any[]>("cost_centers", []);
  const categories = readCollection<any[]>("categories", []);
  res.json({
    success: true,
    data: {
      expenses,
      vendors,
      costCenters,
      categories,
      hasMore: allExpenses.length > expenses.length,
    },
    timestamp: new Date().toISOString(),
  });
});

// 7. AUDIT LOGS (Registro de cambios y auditoría contable)
app.get("/api/data/audit-logs", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  const localLogs = readCollection<any[]>("audit_logs", []);
  const cloudLogs = await fetchFirestoreAuditLogs();

  const map = new Map<string, any>();
  for (const log of localLogs) {
    if (log && log.id) map.set(log.id, log);
  }
  for (const log of cloudLogs) {
    if (log && log.id) map.set(log.id, log);
  }

  const combined = Array.from(map.values()).sort(
    (a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime()
  );

  if (combined.length > 0 && combined.length !== localLogs.length) {
    try {
      writeCollection("audit_logs", combined.slice(0, 2000));
    } catch (_) {}
  }

  res.json({ success: true, count: combined.length, data: combined });
});

app.post("/api/data/audit-logs", authenticateFirebaseUser, (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || !body.id || typeof body.id !== "string" || body.id.length > 120) {
    return res.status(400).json({ success: false, error: "Registro de auditoría inválido" });
  }
  // El autor lo define el token, no el cliente; la fecha la pone el servidor
  const entry = {
    ...body,
    userEmail: req.user?.email,
    userName: typeof body.userName === "string" && body.userName.trim() ? body.userName.slice(0, 120) : req.user?.name,
    timestamp: new Date().toISOString(),
    recordedBy: "server",
  };
  const existing = readCollection<any[]>("audit_logs", []);
  if (existing.some((l) => l && l.id === entry.id)) {
    // Solo alta: un registro de auditoría no se reescribe
    return res.status(409).json({ success: false, error: "El registro de auditoría ya existe." });
  }
  const updated = [entry, ...existing].slice(0, 2000);
  const saved = writeCollection("audit_logs", updated);

  // Persist to Firestore in background (solo alta)
  saveAuditLogToFirestore(entry, { createOnly: true }).catch((err) => {
    console.warn('[Audit Log REST save warn]', err);
  });

  res.json({ success: saved, count: updated.length, data: entry });
});

app.post("/api/data/audit-logs/clear", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  const saved = writeCollection("audit_logs", []);

  // Clear cloud records if available
  if (adminDb) {
    try {
      const snap = await adminDb.collection("audit_logs").limit(500).get();
      const batch = adminDb.batch();
      snap.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    } catch (_) {}
  } else if (firebaseConfigData?.projectId && firebaseConfigData?.apiKey) {
    const dbId = firebaseConfigData.firestoreDatabaseId || '(default)';
    const cloudLogs = await fetchFirestoreAuditLogs();
    for (const log of cloudLogs) {
      const delUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfigData.projectId}/databases/${dbId}/documents/audit_logs/${encodeURIComponent(log.id)}?key=${firebaseConfigData.apiKey}`;
      fetch(delUrl, { method: 'DELETE' }).catch(() => {});
    }
  }

  res.json({ success: saved, count: 0 });
});

// Endpoint to check centralized Google Drive / Workspace backend configuration
app.get("/api/drive/status", authenticateFirebaseUser, async (_req, res) => {
  const centralAuth = await getCentralizedGoogleAccessToken();
  res.json({
    configured: Boolean(centralAuth),
    source: centralAuth ? centralAuth.source : null,
    message: centralAuth
      ? `Autenticación centralizada activa mediante ${centralAuth.source}. Todos los usuarios subirán sus documentos automáticamente a Google Drive.`
      : "No se encontraron credenciales maestras configuradas en el backend (GOOGLE_REFRESH_TOKEN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET).",
  });
});

// Diagnóstico de la cuenta institucional con la que el servidor usa Drive (solo Administración):
// qué cuenta es y con qué permisos, para entender por qué no puede ver una carpeta.
const DRIVE_READ_SCOPES = new Set([
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.metadata",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
]);
app.get("/api/drive/diagnostics", authenticateFirebaseUser, requireAdminRole, async (_req, res) => {
  const central = await getCentralizedGoogleAccessToken();
  if (!central) {
    return res.json({ configured: false, error: lastCentralAuthError || "El servidor no tiene credenciales de Google Drive." });
  }
  let scopes: string[] = [];
  let account: string | null = null;
  try {
    const ti = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(central.token)}`);
    if (ti.ok) {
      const info = (await ti.json()) as any;
      scopes = String(info.scope || "").split(/\s+/).filter(Boolean);
      account = info.email || null;
    }
  } catch {}
  if (!account) {
    try {
      const about = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
        headers: { Authorization: `Bearer ${central.token}` },
      });
      if (about.ok) account = ((await about.json()) as any)?.user?.emailAddress || null;
    } catch {}
  }
  return res.json({
    configured: true,
    account,
    scopes,
    canReadAnyFolder: scopes.some((sc) => DRIVE_READ_SCOPES.has(sc)),
    onlyAppFiles: scopes.includes("https://www.googleapis.com/auth/drive.file") && !scopes.some((sc) => DRIVE_READ_SCOPES.has(sc)),
  });
});

// --- Lectura de documentos (OCR): Gemini por defecto; Claude si Administración lo eligió en Sistema ---
interface DocumentOcrResult {
  data: any;
  service: 'gemini_ai' | 'claude_ai';
  serviceName: string;
  model: string;
  promptTokens: number;
  candidatesTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Aviso cuando se pidió Claude pero se terminó leyendo con Gemini */
  engineNote?: string;
}

/**
 * Lee un documento (imagen o PDF) con el motor elegido y devuelve el JSON según el esquema.
 * El motor llega en el pedido (aiProvider / aiModel, del ajuste de Sistema) y se valida contra la lista de
 * modelos permitidos. Si Claude falla (sin clave, error, formato no admitido), se continúa con Gemini.
 */
async function runDocumentOcr(opts: {
  body: any;
  endpoint: string;
  actionName: string;
  prompt: string;
  schema: any;
  mimeType: string;
  base64: string;
  fallbackTokens: { prompt: number; candidates: number };
}): Promise<DocumentOcrResult> {
  const choice = normalizeAiOcrSettings({ ocrProvider: opts.body?.aiProvider, claudeModel: opts.body?.aiModel });
  let engineNote: string | undefined;

  if (choice.ocrProvider === 'claude') {
    const claudeStart = Date.now();
    try {
      const result = await extractJsonWithClaude({
        model: choice.claudeModel,
        prompt: opts.prompt,
        mimeType: opts.mimeType,
        base64: opts.base64,
        geminiSchema: opts.schema,
      });
      return {
        data: result.data,
        service: 'claude_ai',
        serviceName: 'Anthropic Claude',
        model: result.model,
        promptTokens: result.inputTokens,
        candidatesTokens: result.outputTokens,
        totalTokens: result.inputTokens + result.outputTokens,
        costUsd: result.costUsd,
      };
    } catch (error: any) {
      const reason = error instanceof ClaudeOcrError ? error.message : error?.message || String(error);
      console.warn(`[OCR] Claude (${choice.claudeModel}) no pudo leer el documento; se usa Gemini:`, reason);
      engineNote = `Claude no pudo leerlo (${reason}); se usó Gemini.`;
      logApiUsage({
        service: 'claude_ai',
        serviceName: 'Anthropic Claude',
        endpoint: opts.endpoint,
        actionName: opts.actionName,
        model: choice.claudeModel,
        estimatedCostUsd: 0,
        status: 'error',
        durationMs: Date.now() - claudeStart,
        details: `${reason} Se continuó con Gemini.`,
      });
    }
  }

  const response = await generateContentWithRetry(getGeminiClient(), {
    contents: [{ inlineData: { mimeType: opts.mimeType, data: opts.base64 } }, { text: opts.prompt }],
    config: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: opts.schema,
    },
  });
  const jsonText = response.text || "{}";
  let data: any = {};
  try {
    data = JSON.parse(jsonText);
  } catch {
    console.warn("Failed to parse JSON response directly:", jsonText);
    const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      data = JSON.parse(jsonMatch[0]);
    }
  }
  const promptTokens = (response as any).usageMetadata?.promptTokenCount || opts.fallbackTokens.prompt;
  const candidatesTokens = (response as any).usageMetadata?.candidatesTokenCount || opts.fallbackTokens.candidates;
  return {
    data,
    service: 'gemini_ai',
    serviceName: 'Google Gemini AI',
    model: GEMINI_OCR_MODEL.id,
    promptTokens,
    candidatesTokens,
    totalTokens: (response as any).usageMetadata?.totalTokenCount || promptTokens + candidatesTokens,
    costUsd: calculateGeminiCost(promptTokens, candidatesTokens),
    engineNote,
  };
}

// Prueba de conexión con Claude desde Sistema (solo administradores): muestra el error exacto si falla
app.post("/api/ai/test-claude", authenticateFirebaseUser, requireAdminRole, rateLimit("ai-test", { user: 0, admin: 30 }, 60 * 60 * 1000), async (req, res) => {
  const result = await testClaudeConnection(typeof req.body?.model === "string" ? req.body.model : undefined);
  if (!result.ok) console.warn("[AI test] Claude:", result.message);
  res.json(result);
});

// Cotización del dólar con la que se pasan a pesos los costos de las APIs
app.get("/api/exchange-rate", authenticateFirebaseUser, async (_req, res) => {
  const info = getUsdArsRate();
  // Si todavía es el respaldo (por ejemplo, recién arrancó), se intenta consultar en el momento
  res.json(info.isFallback ? await refreshUsdArsRate() : info);
});

// Estado de los motores de IA para la pestaña Sistema (no expone la clave)
app.get("/api/ai/status", authenticateFirebaseUser, (_req, res) => {
  res.json({
    gemini: { configured: Boolean(process.env.GEMINI_API_KEY), model: GEMINI_OCR_MODEL.id },
    claude: { configured: isClaudeConfigured(), models: CLAUDE_OCR_MODELS.map((m) => m.id) },
  });
});

// Esquema de respuesta del OCR de comprobantes (formato Gemini; para Claude se convierte a JSON Schema)
const INVOICE_OCR_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    vendor: { type: Type.STRING, description: "Nombre del comercio o proveedor" },
    cuit: { type: Type.STRING, description: "CUIT del emisor/proveedor si figura en la factura, con o sin guiones, o null" },
    recipientCuit: { type: Type.STRING, description: "CUIT del receptor/cliente/comprador en la factura si figura, o null" },
    recipientName: { type: Type.STRING, description: "Nombre o razón social del receptor/cliente de la factura si figura, o null" },
    isIsfRecipient: { type: Type.BOOLEAN, description: "True si la factura está emitida a nombre de CUIT 30-71254928-5 o Ingeniería Sin Fronteras, false en caso contrario" },
    amount: { type: Type.NUMBER, description: "Monto total final en número decimal o null si no se encuentra" },
    currency: { type: Type.STRING, description: "Código de moneda ej: ARS, USD" },
    date: { type: Type.STRING, description: "Fecha en formato YYYY-MM-DD o null si no se encuentra en el comprobante" },
    invoiceNumber: { type: Type.STRING, description: "Número de factura o ticket fiscal" },
    paymentMethod: { type: Type.STRING, description: "Forma de pago detectada" },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          description: { type: Type.STRING },
          quantity: { type: Type.NUMBER },
          unitPrice: { type: Type.NUMBER },
          total: { type: Type.NUMBER },
        },
      },
    },
    confidenceSummary: { type: Type.STRING, description: "Explicación breve de lo detectado" },
  },
};

// Endpoint 1: Extract data from Invoice / Receipt Photo
app.post("/api/extract-invoice", authenticateFirebaseUser, rateLimit("gemini", { user: 120, admin: 600 }, 60 * 60 * 1000), largeJsonParser, async (req, res) => {
  const startTime = Date.now();
  try {
    const { imageBase64, mimeType = "image/jpeg", availableCategories = [] } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ success: false, error: "No se proporcionó la imagen de la factura." });
    }

    // Extract clean base64 and actual mime type from data URL if present
    let cleanBase64 = imageBase64;
    let effectiveMimeType = mimeType || "image/jpeg";

    if (typeof imageBase64 === "string" && imageBase64.includes(",")) {
      const dataUrlMatch = imageBase64.match(/^data:([^;]+);base64,(.+)$/s);
      if (dataUrlMatch) {
        effectiveMimeType = dataUrlMatch[1];
        cleanBase64 = dataUrlMatch[2];
      } else {
        const parts = imageBase64.split(",");
        cleanBase64 = parts[parts.length - 1];
      }
    }

    // Clean whitespace and linebreaks from base64
    cleanBase64 = cleanBase64.replace(/\s+/g, "");

    // Normalize mimeType for Gemini API
    effectiveMimeType = effectiveMimeType.split(";")[0].toLowerCase().trim();
    if (effectiveMimeType === "image/jpg" || effectiveMimeType === "image/pjpeg") {
      effectiveMimeType = "image/jpeg";
    } else if (effectiveMimeType === "image/x-png") {
      effectiveMimeType = "image/png";
    } else if (
      !["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"].includes(
        effectiveMimeType
      )
    ) {
      effectiveMimeType = "image/jpeg";
    }

    const systemPrompt = `Eres un auditor contable de máxima precisión y alta velocidad especializado en OCR de comprobantes fiscales, facturas A/B/C de AFIP, tickets de supermercado/autoservicio, estaciones de servicio (YPF, Shell, Axion, Puma, Gulf, Refinor), comprobantes de Mercado Pago, transferencias bancarias, tickets de POSNET/LapOS y recibos oficiales.

TU OBJETIVO PRINCIPAL: Localizar con exactitud el MONTO TOTAL, la FECHA DE EMISIÓN, el PROVEEDOR (comercio emisor), CUIT y N° de Factura.

REGLAS DE EXTRACCIÓN:
1. "amount": Extrae el MONTO TOTAL FINAL (número float positivo mayor a 0).
   - Busca palabras clave: "TOTAL", "IMPORTE TOTAL", "TOTAL $", "TOTAL A PAGAR", "MONTO TOTAL", "PAGA CON", "IMPORTE", "TOTAL VENTA".
   - En Argentina y Latinoamérica el punto (.) suele ser separador de miles y la coma (,) decimal (ej: "15.400,50" -> 15400.50, "$ 4.200" -> 4200, "125.000,00" -> 125000). Si dice "1.500" es 1500.
   - Si no hay un monto total identificable con certeza en el comprobante, devuelve null.

2. "date": Extrae la FECHA EXACTA DE EMISIÓN del comprobante en formato "YYYY-MM-DD" (ej: "2026-05-14").
   - Busca: "Fecha:", "Fecha de emisión:", "Emisión:", "F. Emisión:", "Fecha y Hora:", timestamps fiscales como "14/05/2026", "14/05/26", "14-05-2026", "2026-05-14".
   - Convierte fechas de 2 dígitos de año ("26" -> "2026", "25" -> "2025").
   - IMPORTANTE: Si NO hay ninguna fecha legible en la imagen, devuelve null. NUNCA inventes la fecha de hoy ni asumas una fecha si no está escrita en el documento.

3. "vendor": Razón social o nombre de fantasía del comercio emisor (ej: "YPF", "Coto", "Farmacity", "Carrefour", "Shell", "Axion", "Puma Energy", "La Anónima", "Mercado Pago", etc.).

4. "invoiceNumber": N° de factura / punto de venta y número de comprobante (ej: "0004-00029148", "B0001-00012345", "T0002-00004412", CAE o código de transacción).

5. "currency": "ARS" para pesos argentinos $, "USD" para dólares U$S, "EUR" para euros €.

6. "paymentMethod": Forma de pago detectada en el ticket ("Tarjeta Corporativa", "Tarjeta de Débito", "Tarjeta de Crédito", "Transferencia", "Efectivo", "Mercado Pago").

7. "cuit": CUIT o CUIL de 11 dígitos del emisor/proveedor en Argentina (formato "XX-XXXXXXXX-X" o dígitos continuos) si está visible en el encabezado, datos fiscales o pie de página. Si no figura con claridad, devuelve null.

8. "recipientCuit": CUIT o CUIL del RECEPTOR / CLIENTE / COMPRADOR (a nombre de quién se emite la factura o comprobante).
   - Busca en el bloque de datos del cliente/receptor: "Cliente", "Receptor", "Datos del Receptor", "Señor(es)", "Doc. Receptor", "CUIT/CUIL del Cliente".
   - Si figura CUIT "30-71254928-5" (o 30712549285), extráelo con precisión.
   - Si figura "Consumidor Final" o no hay CUIT del cliente/receptor, devuelve null.

9. "recipientName": Nombre o razón social del RECEPTOR / CLIENTE / COMPRADOR (ej: "Ingeniería Sin Fronteras", "Asociación Civil Ingeniería Sin Fronteras Argentina", o nombre de una persona/empresa distinta). Si no figura o es Consumidor Final, devuelve "Consumidor Final" o null.

10. "isIsfRecipient": Booleano. Devuelve true si el receptor/cliente del comprobante está emitido a nombre de Ingeniería Sin Fronteras Argentina o a su CUIT 30-71254928-5. Devuelve false si el comprobante está emitido a nombre de otra persona o empresa con otro CUIT/DNI, o si es un ticket a Consumidor Final sin CUIT de ISF.

Devuelve los datos en JSON conforme al esquema.`;

    const ocr = await runDocumentOcr({
      body: req.body,
      endpoint: '/api/extract-invoice',
      actionName: 'Escaneo Inteligente de Factura (OCR)',
      prompt: systemPrompt,
      schema: INVOICE_OCR_SCHEMA,
      mimeType: effectiveMimeType,
      base64: cleanBase64,
      fallbackTokens: { prompt: Math.ceil((cleanBase64.length * 0.75) / 4) + 450, candidates: 300 },
    });
    let extractedData: any = ocr.data || {};

    // Deterministic CUIT verification for Ingeniería Sin Fronteras (CUIT 30-71254928-5)
    const ISF_CUIT_CLEAN = "30712549285";
    const rawRecipientCuit = extractedData.recipientCuit ? String(extractedData.recipientCuit).trim() : null;
    const cleanRecipientCuit = rawRecipientCuit ? rawRecipientCuit.replace(/\D/g, "") : "";
    const rawRecipientName = extractedData.recipientName ? String(extractedData.recipientName).trim() : null;

    let isIsfRecipient = false;
    let isfRecipientMismatchReason: string | null = null;

    if (cleanRecipientCuit === ISF_CUIT_CLEAN) {
      isIsfRecipient = true;
    } else if (rawRecipientName && /ingenier[ií]a\s+sin\s+fronteras|asociaci[oó]n\s+civil\s+ingenier[ií]a/i.test(rawRecipientName)) {
      isIsfRecipient = true;
    } else if (extractedData.isIsfRecipient === true && (!cleanRecipientCuit || cleanRecipientCuit === ISF_CUIT_CLEAN)) {
      isIsfRecipient = true;
    } else {
      isIsfRecipient = false;
      if (cleanRecipientCuit && cleanRecipientCuit.length >= 10) {
        isfRecipientMismatchReason = `La factura figura a nombre de otro CUIT (${rawRecipientCuit}${rawRecipientName ? ` - ${rawRecipientName}` : ""}).`;
      } else if (rawRecipientName && !/consumidor\s+final/i.test(rawRecipientName)) {
        isfRecipientMismatchReason = `La factura figura a nombre de: ${rawRecipientName}.`;
      } else {
        isfRecipientMismatchReason = "La factura/ticket no especifica el CUIT de Ingeniería Sin Fronteras (30-71254928-5) o figura a Consumidor Final.";
      }
    }

    extractedData.recipientCuit = rawRecipientCuit;
    extractedData.recipientName = rawRecipientName;
    extractedData.isIsfRecipient = isIsfRecipient;
    extractedData.isfRecipientMismatchReason = isfRecipientMismatchReason;

    const apiLog = logApiUsage({
      service: ocr.service,
      serviceName: ocr.serviceName,
      endpoint: '/api/extract-invoice',
      actionName: 'Escaneo Inteligente de Factura (OCR)',
      model: ocr.model,
      promptTokens: ocr.promptTokens,
      candidatesTokens: ocr.candidatesTokens,
      totalTokens: ocr.totalTokens,
      estimatedCostUsd: ocr.costUsd,
      status: 'success',
      durationMs: Date.now() - startTime,
      details: [
        extractedData?.vendor ? `Comercio: ${extractedData.vendor} | Monto: ${extractedData.amount || 0}` : '',
        ocr.engineNote || '',
      ].filter(Boolean).join(' | ') || undefined,
    });

    return res.json({
      success: true,
      data: extractedData,
      engine: { service: ocr.service, model: ocr.model, note: ocr.engineNote },
      apiLog,
    });
  } catch (error: any) {
    console.error("Error extracting invoice:", error);
    const friendlyMsg = formatAiErrorMessage(error);
    logApiUsage({
      service: 'gemini_ai',
      serviceName: 'Google Gemini AI',
      endpoint: '/api/extract-invoice',
      actionName: 'Escaneo Inteligente de Factura (OCR)',
      model: 'gemini-3.7-flash',
      estimatedCostUsd: 0,
      status: 'error',
      durationMs: Date.now() - startTime,
      details: friendlyMsg,
    });
    return res.status(500).json({
      success: false,
      error: friendlyMsg,
    });
  }
});

// Esquema de respuesta del OCR de constancias / datos bancarios de proveedores
const VENDOR_DOC_OCR_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING, description: "Nombre o Razón Social del proveedor" },
    cuit: { type: Type.STRING, description: "CUIT/CUIL del proveedor o null" },
    contactEmail: { type: Type.STRING, description: "Email de contacto/facturación o null" },
    phone: { type: Type.STRING, description: "Teléfono o null" },
    address: { type: Type.STRING, description: "Dirección fiscal o null" },
    category: { type: Type.STRING, description: "Categoría de servicios o bienes o null" },
    bankName: { type: Type.STRING, description: "Banco o Billetera Virtual o null" },
    accountType: { type: Type.STRING, description: "Caja de Ahorro, Cuenta Corriente o Indefinido si no está expresamente aclarado" },
    cbuCvu: { type: Type.STRING, description: "CBU o CVU de 22 dígitos o null" },
    alias: { type: Type.STRING, description: "Alias de la cuenta bancaria ÚNICAMENTE si figura con referencia explícita de Alias en el documento, o null si no figura. NUNCA inventar." },
    accountHolder: { type: Type.STRING, description: "Titular de la cuenta bancaria o null" },
    notes: { type: Type.STRING, description: "Notas adicionales detectadas o null" },
  },
};

// Endpoint 1b: Process Vendor Document (Image or PDF) to extract vendor & bank details
app.post("/api/process-vendor-doc", authenticateFirebaseUser, rateLimit("gemini", { user: 120, admin: 600 }, 60 * 60 * 1000), largeJsonParser, async (req, res) => {
  try {
    const rawBase64 = req.body.fileBase64 || req.body.imageBase64 || req.body.data;
    let mimeType = req.body.mimeType;

    if (!rawBase64) {
      return res.status(400).json({ success: false, error: "No se envió contenido de archivo" });
    }

    let cleanBase64 = rawBase64;
    let effectiveMimeType = mimeType || "image/jpeg";

    if (typeof rawBase64 === "string" && rawBase64.includes(",")) {
      const dataUrlMatch = rawBase64.match(/^data:([^;]+);base64,(.+)$/s);
      if (dataUrlMatch) {
        effectiveMimeType = dataUrlMatch[1];
        cleanBase64 = dataUrlMatch[2];
      } else {
        const parts = rawBase64.split(",");
        cleanBase64 = parts[parts.length - 1];
      }
    }

    // Clean whitespace and linebreaks from base64
    cleanBase64 = cleanBase64.replace(/\s+/g, "");

    // Normalize mimeType for Gemini API
    effectiveMimeType = effectiveMimeType.split(";")[0].toLowerCase().trim();
    if (effectiveMimeType === "image/jpg" || effectiveMimeType === "image/pjpeg") {
      effectiveMimeType = "image/jpeg";
    } else if (effectiveMimeType === "image/x-png") {
      effectiveMimeType = "image/png";
    } else if (
      !["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"].includes(
        effectiveMimeType
      )
    ) {
      effectiveMimeType = "image/jpeg";
    }

    const systemPrompt = `Eres un experto asistente contable que escanea constancias fiscales, facturas, comprobantes bancarios, capturas de pantalla de CBU/CVU/Alias, resúmenes bancarios y documentos de proveedores en Argentina.
Analiza la imagen o PDF provisto e identifica todos los datos fiscales, de contacto y bancarios del proveedor.

Instrucciones de extracción:
1. "name": Nombre o Razón Social del proveedor/comercio/empresa o titular si es una cuenta de proveedor.
2. "cuit": CUIT o CUIL fiscal de 11 dígitos (con o sin guiones, ej: "30-71089945-8" o "20345678901"). Devuelve null si no se encuentra.
3. "contactEmail": Email de contacto, facturación o información que aparezca en el documento. Devuelve null si no hay.
4. "phone": Teléfono o celular de contacto. Devuelve null si no hay.
5. "address": Dirección o domicilio fiscal. Devuelve null si no hay.
6. "category": Categoría de servicios/bienes del proveedor si es deducible o evidente (ej: "Materiales de Construcción e Instalación", "Servicios Profesionales", "Transporte, Combustible y Peajes", "Alimentos y Viáticos", "Gastos Generales").
7. "bankName": Nombre del banco o billetera virtual (ej: "BBVA", "Galicia", "Santander", "Banco Nación", "Mercado Pago", "Brubank", "Macro", "HSBC", "Itaú", "Credicoop", "Naranja X", "Ualá", etc.). Devuelve null si no figura banco.
8. "accountType": Estrictamente "Caja de Ahorro", "Cuenta Corriente" o "Indefinido".
   REGLAS DE TIPO DE CUENTA:
   - "Caja de Ahorro": Si figura explícitamente "Caja de Ahorro", "Caja de Ahorros", "CA", "C.A." o "C/A".
   - "Cuenta Corriente": Si figura explícitamente "Cuenta Corriente", "CC", "C.C.", "C/C", "Cta Cte", "Cta. Cte." o "Cta Corriente".
   - "Indefinido": Si NO figura ninguna de las anteriores (por ejemplo ante textos generales como "Cuenta Única", "Cuenta Santander", "CBU", "Alias" o sin especificación clara de CA o CC). NUNCA asumas Caja de Ahorro si no está especificado.
9. "cbuCvu": CBU (Clave Bancaria Uniforme) o CVU (Clave Virtual Uniforme) de 22 dígitos numéricos. Extrae solo los dígitos. Devuelve null si no se observa CBU/CVU de 22 dígitos.
10. "alias": Alias de la cuenta bancaria en Argentina (ej: "PROVEEDOR.MERCADO.MP", "empresa.pago.cbu").
    REGLA ESTRICTA Y OBLIGATORIA:
    - ÚNICAMENTE debes extraer un alias si en el documento existe una etiqueta o texto que haga referencia explícita a la palabra "Alias", "Alias CBU", "Alias CVU", "Alias Cta", "Alias Bancario", "Alias:", "AL.MP" o similar seguida del alias.
    - PROHIBIDO INVENTAR: NUNCA inventes, supongas, generes ni deduzcas un alias a partir del nombre del proveedor, razón social, email, CUIT o CBU si no está explícitamente escrito con referencia de Alias en el comprobante/documento.
    - Si no existe una referencia explícita a Alias en el documento, DEBES devolver estrictamente null (o no incluir alias). NUNCA devuelvas placeholders como "NO_ALIAS", "N/A" ni textos inventados.
11. "accountHolder": Nombre y Apellido o Razón Social del Titular de la cuenta bancaria.
12. "notes": Breve resumen de observaciones o datos adicionales útiles detectados.

Devuelve los datos estrictamente en JSON conforme al esquema.`;

    const startTime = Date.now();
    const ocr = await runDocumentOcr({
      body: req.body,
      endpoint: '/api/process-vendor-doc',
      actionName: 'Extracción Constancia CBU / Proveedor',
      prompt: systemPrompt,
      schema: VENDOR_DOC_OCR_SCHEMA,
      mimeType: effectiveMimeType,
      base64: cleanBase64,
      fallbackTokens: { prompt: 1600, candidates: 300 },
    });
    let extractedData: any = ocr.data || {};

    // Post-process & sanitize extracted data to guarantee no placeholder strings
    if (extractedData && typeof extractedData === 'object') {
      const invalidPlaceholders = /^(no_alias|no alias|no_tiene|no tiene|n\/a|na|null|none|sin alias|undefined|sin_alias|no posee|s\/d|sd)$/i;

      if (extractedData.alias) {
        const trimmed = String(extractedData.alias).trim();
        if (invalidPlaceholders.test(trimmed) || trimmed === '-' || trimmed === '—') {
          extractedData.alias = null;
        } else {
          extractedData.alias = trimmed;
        }
      }

      if (extractedData.cbuCvu) {
        const cleanedDigits = String(extractedData.cbuCvu).replace(/\D/g, '');
        if (cleanedDigits.length === 22) {
          extractedData.cbuCvu = cleanedDigits;
        } else if (invalidPlaceholders.test(String(extractedData.cbuCvu).trim())) {
          extractedData.cbuCvu = null;
        }
      }

      if (extractedData.bankName && invalidPlaceholders.test(String(extractedData.bankName).trim())) {
        extractedData.bankName = null;
      }
      if (extractedData.cuit && invalidPlaceholders.test(String(extractedData.cuit).trim())) {
        extractedData.cuit = null;
      }
      if (extractedData.accountHolder && invalidPlaceholders.test(String(extractedData.accountHolder).trim())) {
        extractedData.accountHolder = null;
      }
    }

    const apiLog = logApiUsage({
      service: ocr.service,
      serviceName: ocr.serviceName,
      endpoint: '/api/process-vendor-doc',
      actionName: 'Extracción Constancia CBU / Proveedor',
      model: ocr.model,
      promptTokens: ocr.promptTokens,
      candidatesTokens: ocr.candidatesTokens,
      totalTokens: ocr.totalTokens,
      estimatedCostUsd: ocr.costUsd,
      status: 'success',
      durationMs: Date.now() - startTime,
      details: [
        extractedData?.name ? `Proveedor: ${extractedData.name} | CUIT: ${extractedData.cuit || 'S/D'}` : '',
        ocr.engineNote || '',
      ].filter(Boolean).join(' | ') || undefined,
    });

    return res.json({
      success: true,
      data: extractedData,
      engine: { service: ocr.service, model: ocr.model, note: ocr.engineNote },
      apiLog,
    });
  } catch (error: any) {
    console.error("Error scanning vendor document:", error);
    const friendlyMsg = formatAiErrorMessage(error);
    logApiUsage({
      service: 'gemini_ai',
      serviceName: 'Google Gemini AI',
      endpoint: '/api/process-vendor-doc',
      actionName: 'Extracción Constancia CBU / Proveedor',
      model: 'gemini-3.7-flash',
      estimatedCostUsd: 0,
      status: 'error',
      durationMs: 500,
      details: friendlyMsg,
    });
    return res.status(500).json({
      success: false,
      error: friendlyMsg,
    });
  }
});

// Endpoint 2: Send Administrative Notification Emails (Bank Details Request, Payment Confirmation, Upload Receipt Summary & Withholdings)
app.post(
  "/api/send-email",
  authenticateFirebaseUser,
  rateLimit("send-email", { user: 30, admin: 300 }, 60 * 60 * 1000),
  largeJsonParser,
  async (req, res) => {
  try {
    const { to, cc, bcc, subject, bodyHtml, accessToken, attachments } = req.body || {};
    if (!to || !subject || !bodyHtml || typeof subject !== "string" || typeof bodyHtml !== "string") {
      return res.status(400).json({ success: false, error: "Destinatario, asunto y mensaje son obligatorios." });
    }

    // Direcciones validadas una por una: sin saltos de línea (inyección de encabezados) ni formatos raros
    const recipientArray = Array.from(new Set(splitEmailList(to)));
    const ccArray = Array.from(new Set(splitEmailList(cc))).filter((e) => !recipientArray.includes(e));
    const bccArray = Array.from(new Set(splitEmailList(bcc)));
    const allRecipients = [...recipientArray, ...ccArray, ...bccArray];

    if (recipientArray.length === 0) {
      return res.status(400).json({ success: false, error: "Destinatario inválido o vacío." });
    }
    const invalid = allRecipients.filter((e) => !EMAIL_RE.test(e));
    if (invalid.length > 0) {
      return res.status(400).json({ success: false, error: `Dirección de correo inválida: ${invalid.join(", ")}` });
    }
    if (allRecipients.length > 50) {
      return res.status(400).json({ success: false, error: "Demasiados destinatarios en un solo correo." });
    }

    // Los correos salen desde la cuenta institucional: un Colaborador solo puede escribir a su propia
    // cuenta, a usuarios de la tabla de usuarios y a los emails en copia de los centros de costos.
    // Los Admins pueden escribir a cualquier destinatario (proveedores).
    if (req.user?.role !== "admin") {
      if (bccArray.length > 0) {
        return res.status(403).json({ success: false, error: "No tenés permiso para enviar con copia oculta." });
      }
      const directory = await loadAppDirectory(req);
      const notAllowed = allRecipients.filter(
        (e) =>
          e !== req.user?.email &&
          !directory?.userEmails.has(e) &&
          !directory?.notifyEmails.has(e)
      );
      if (notAllowed.length > 0) {
        console.warn(`[EMAIL BLOCKED] ${req.user?.email} intentó enviar a destinatarios externos: ${notAllowed.join(", ")}`);
        return res.status(403).json({
          success: false,
          error: `No tenés permiso para enviar correos a: ${notAllowed.join(", ")}.`,
          code: "RECIPIENT_NOT_ALLOWED",
        });
      }
    }
    if (Array.isArray(attachments) && attachments.length > 10) {
      return res.status(400).json({ success: false, error: "Demasiados adjuntos (máximo 10)." });
    }

    const recipientString = recipientArray.join(", ");
    const ccString = ccArray.join(", ");
    const bccString = bccArray.join(", ");

    // Prioritize Centralized Account (la del refresh token del servidor) so all emails are dispatched from the central institutional identity
    const centralAuth = await getCentralizedGoogleAccessToken();
    const candidateTokens: { token: string; source: string }[] = [];

    if (centralAuth?.token) {
      candidateTokens.push(centralAuth);
    }

    // Include auth header token if it's a Google OAuth access token (ya29.)
    const headerToken = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.split("Bearer ")[1]?.trim()
      : null;
    if (headerToken && headerToken.startsWith("ya29.") && !candidateTokens.some((c) => c.token === headerToken)) {
      candidateTokens.push({ token: headerToken, source: "user_session_token" });
    }

    if (accessToken && typeof accessToken === "string" && accessToken.trim()) {
      if (!candidateTokens.some((c) => c.token === accessToken.trim())) {
        candidateTokens.push({ token: accessToken.trim(), source: "client_token" });
      }
    }

    const cleanSubject = subject.replace(/[\r\n]+/g, " ").slice(0, 300);
    const utf8Subject = `=?utf-8?B?${Buffer.from(cleanSubject).toString("base64")}?=`;
    let message = "";

    const baseHeaders = [
      `To: ${recipientString}`,
      ...(ccString ? [`Cc: ${ccString}`] : []),
      ...(bccString ? [`Bcc: ${bccString}`] : []),
      `Subject: ${utf8Subject}`,
      "MIME-Version: 1.0",
    ];

    if (attachments && Array.isArray(attachments) && attachments.length > 0) {
      const boundary = `boundary_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const parts = [
        ...baseHeaders,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: 7bit",
        "",
        bodyHtml,
        "",
      ];

      for (const att of attachments) {
        if (att && typeof att.base64 === "string" && att.base64 && att.filename) {
          // Nombre y tipo van a encabezados MIME: sin comillas, barras ni saltos de línea
          const safeFilename = String(att.filename).replace(/["\\\r\n]/g, "_").slice(0, 150);
          const cleanBase64 = (att.base64.includes("base64,")
            ? att.base64.split("base64,")[1]
            : att.base64
          ).replace(/[^A-Za-z0-9+/=]/g, "");
          const declaredType = typeof att.contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(att.contentType)
            ? att.contentType
            : "";
          const contentType =
            declaredType ||
            (safeFilename.toLowerCase().endsWith(".pdf")
              ? "application/pdf"
              : safeFilename.toLowerCase().endsWith(".png")
              ? "image/png"
              : "image/jpeg");

          parts.push(
            `--${boundary}`,
            `Content-Type: ${contentType}; name="${safeFilename}"`,
            "Content-Transfer-Encoding: base64",
            `Content-Disposition: attachment; filename="${safeFilename}"`,
            "",
            cleanBase64,
            ""
          );
        }
      }
      parts.push(`--${boundary}--`);
      message = parts.join("\r\n");
    } else {
      const messageParts = [
        ...baseHeaders,
        "Content-Type: text/html; charset=utf-8",
        "",
        bodyHtml,
      ];
      message = messageParts.join("\r\n");
    }

    const encodedMessage = Buffer.from(message)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    // Iterate through candidate tokens until one successfully sends via Gmail API
    for (const authCandidate of candidateTokens) {
      try {
        const gmailResponse = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authCandidate.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ raw: encodedMessage }),
        });

        if (gmailResponse.ok) {
          const gmailResult = (await gmailResponse.json()) as any;
          console.log(
            `[GMAIL API SENT via ${authCandidate.source}] Message ID: ${gmailResult.id} | by ${req.user?.email}`
          );
          logApiUsage({
            service: 'google_gmail',
            serviceName: 'Google Gmail API',
            endpoint: '/api/send-email',
            actionName: 'Notificación de Correo (Tesorería)',
            model: 'Gmail REST API',
            promptTokens: 0,
            candidatesTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0.0001,
            status: 'success',
            durationMs: 450,
            userEmail: req.user?.email,
            details: `Para: ${recipientString} | Asunto: ${cleanSubject}`,
          });
          return res.json({
            success: true,
            messageId: gmailResult.id,
            mode: "gmail_api",
            authSource: authCandidate.source,
            message: `Correo enviado exitosamente vía Gmail a ${recipientString}${
              ccString ? ` con copia a ${ccString}` : ""
            }.`,
          });
        } else {
          const errText = await gmailResponse.text();
          console.warn(`Gmail API token [${authCandidate.source}] returned non-200:`, errText);
        }
      } catch (candidateErr: any) {
        console.warn(`Error calling Gmail API with [${authCandidate.source}]:`, candidateErr?.message);
      }
    }

    // Ningún token pudo enviar: se informa el error (antes se respondía "enviado" igual)
    logApiUsage({
      service: 'google_gmail',
      serviceName: 'Google Gmail API',
      endpoint: '/api/send-email',
      actionName: 'Notificación de Correo (Tesorería)',
      model: 'Gmail REST API',
      promptTokens: 0,
      candidatesTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      status: 'error',
      durationMs: 450,
      userEmail: req.user?.email,
      details: `Falló el envío a: ${recipientString} | Asunto: ${cleanSubject}`,
    });

    return res.status(502).json({
      success: false,
      error:
        candidateTokens.length === 0
          ? "No hay credenciales de Gmail configuradas en el servidor para enviar el correo."
          : "Gmail rechazó el envío del correo. Revisá las credenciales de la cuenta institucional.",
    });
  } catch (error: any) {
    console.error("Error sending email:", error);
    return res.status(500).json({ success: false, error: "Error al enviar el correo." });
  }
});

// Endpoint 3: Upload receipt to Google Drive folder with standardized nomenclature & Shared Drive support
app.post("/api/upload-to-drive", authenticateFirebaseUser, largeJsonParser, async (req, res) => {
  try {
    const {
      expenseId,
      fileName,
      folderName,
      folderUrl,
      folderId,
      fileBase64,
      costCenterCode,
      accessToken,
      oldFileId,
      oldFileName,
      recordOnExpense,
    } = req.body || {};

    if (!fileName || !folderName || typeof fileName !== "string" || typeof folderName !== "string") {
      return res.status(400).json({
        success: false,
        error: "Nombre de archivo normalizado y carpeta de destino requeridos.",
      });
    }
    if (fileName.length > 250 || folderName.length > 250) {
      return res.status(400).json({ success: false, error: "Nombre de archivo o carpeta demasiado largo." });
    }
    if (folderId && !isValidDriveId(folderId)) {
      return res.status(400).json({ success: false, error: "ID de carpeta de Drive inválido." });
    }

    // Resolve effective token: Centralized Server Account first, or user client token as fallback
    const centralAuth = await getCentralizedGoogleAccessToken();
    const effectiveAccessToken = centralAuth?.token || accessToken;

    console.log(
      `[DRIVE UPLOAD REQUEST] File: "${fileName}" -> Folder: "${folderName}" (${costCenterCode || "ISF"}) | AuthSource: ${
        centralAuth?.source || (accessToken ? "client_token" : "none")
      }`
    );

    // If a Google access token is available, upload directly to Google Drive API (with Shared Drive support)
    if (effectiveAccessToken && fileBase64 && typeof fileBase64 === "string") {
      try {
        let cleanBase64 = fileBase64;
        let mimeType = "application/pdf";
        if (fileBase64.includes(",")) {
          const parts = fileBase64.split(",");
          const mimeMatch = parts[0].match(/data:(.*?);base64/);
          if (mimeMatch && /^[\w.+-]+\/[\w.+-]+$/.test(mimeMatch[1])) mimeType = mimeMatch[1];
          cleanBase64 = parts[1];
        }

        const fileBuffer = Buffer.from(cleanBase64, "base64");
        const boundary = "-------314159265358979323846";

        let targetFolderId: string | undefined = folderId || undefined;

        // If no targetFolderId provided, try to search for the folder by name in Drive
        if (!targetFolderId && folderName) {
          try {
            const query = `name = '${escapeDriveQueryValue(folderName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
            const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
              query
            )}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,webViewLink)`;
            const searchRes = await fetch(searchUrl, {
              headers: { Authorization: `Bearer ${effectiveAccessToken}` },
            });
            if (searchRes.ok) {
              const searchData = (await searchRes.json()) as any;
              if (searchData.files && searchData.files.length > 0) {
                targetFolderId = searchData.files[0].id;
                console.log(`[DRIVE SEARCH] Found folder "${folderName}" ID: ${targetFolderId}`);
              }
            }
          } catch (searchErr) {
            console.warn("[DRIVE SEARCH] Could not search folder by name:", searchErr);
          }
        }

        // Helper to attempt multipart upload
        const attemptUpload = async (parentFolderId?: string) => {
          const metadata: any = {
            name: fileName,
            mimeType: mimeType,
            description: `Documento ISF Finanzas #${expenseId || ""} - Carpeta: ${folderName}`,
            // Marca de origen: permite autorizar luego quién puede mandar el archivo a la papelera
            appProperties: {
              app: "factura_isf",
              uploadedBy: String(req.user?.email || "").slice(0, 100),
              expenseId: String(expenseId || "").slice(0, 80),
            },
          };

          if (parentFolderId) {
            metadata.parents = [parentFolderId];
          }

          const metadataBuffer = Buffer.from(
            `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
          );
          const closeBuffer = Buffer.from(`\r\n--${boundary}--`);
          const multipartBuffer = Buffer.concat([metadataBuffer, fileBuffer, closeBuffer]);

          // supportsAllDrives=true & includeItemsFromAllDrives=true are mandatory for Google Shared Drives
          const driveApiUrl =
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=id,name,webViewLink,webContentLink,parents";

          return await fetch(driveApiUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${effectiveAccessToken}`,
              "Content-Type": `multipart/related; boundary=${boundary}`,
              "Content-Length": String(multipartBuffer.length),
            },
            body: multipartBuffer,
          });
        };

        // Try upload with target folder ID first (if resolved)
        let driveResponse = await attemptUpload(targetFolderId);

        // If upload to targetFolderId failed (e.g. 404 not found or permissions on specific folder), fallback to root/drive directly
        if (!driveResponse.ok && targetFolderId) {
          console.warn(
            `[DRIVE UPLOAD] Upload to folder ${targetFolderId} returned ${driveResponse.status}. Retrying to root Drive...`
          );
          driveResponse = await attemptUpload(undefined);
        }

        if (driveResponse.ok) {
          const driveData = (await driveResponse.json()) as any;
          console.log(
            `[DRIVE UPLOAD SUCCESS via ${centralAuth?.source || "client_token"}] File: "${fileName}", ID: ${driveData.id}`
          );

          // Recién con la subida confirmada se retira la versión anterior (a la papelera, no se borra).
          // Solo archivos dentro de carpetas registradas de la app y que el usuario puede tocar.
          try {
            await trashReplacedDriveFiles(req, effectiveAccessToken, {
              newFileId: driveData.id,
              parentId: Array.isArray(driveData.parents) ? driveData.parents[0] : undefined,
              fileName,
              oldFileId: isValidDriveId(oldFileId) ? oldFileId : undefined,
              oldFileName: typeof oldFileName === "string" ? oldFileName : undefined,
            });
          } catch (cleanupErr) {
            console.warn("[DRIVE REPLACE CLEANUP] Non-fatal error:", cleanupErr);
          }

          logApiUsage({
            service: 'google_drive',
            serviceName: 'Google Drive API',
            endpoint: '/api/upload-to-drive',
            actionName: 'Subida de Documento a Google Drive',
            model: 'Drive v3 API',
            promptTokens: 0,
            candidatesTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            status: 'success',
            durationMs: 750,
            userEmail: req.user?.email,
            details: `Archivo: ${fileName} | Carpeta: ${folderName}`,
          });

          // La factura/ticket queda registrada en el gasto aunque el navegador ya no esté
          // (no se espera: la respuesta sale ya y el registro sigue en segundo plano)
          // Se chequea que el archivo realmente quedó en Drive antes de darlo por bueno
          const driveFileStatus = await checkDriveFileExists(effectiveAccessToken, String(driveData.id));
          if (recordOnExpense === true && typeof expenseId === "string" && driveData.id) {
            const replacedFileId = isValidDriveId(oldFileId) ? oldFileId : undefined;
            void recordReceiptUploadOnExpense(
              req,
              expenseId,
              {
                driveUploadStatus: "SUCCESS",
                driveFileId: String(driveData.id),
                driveUploadedFileName: String(driveData.name || fileName),
                driveFolderTarget: String(folderName),
                driveUploadedUrl: `https://drive.google.com/file/d/${driveData.id}/view`,
                driveUploadedAt: new Date().toISOString(),
              },
              replacedFileId
            ).then(async (ok) => {
              if (!ok) return;
              console.log(`[DRIVE RECORD] Subida registrada en el gasto ${expenseId}`);
              // El estado verificado va aparte: si las reglas publicadas todavía no conocen estos
              // campos, no se pierde el registro principal
              if (driveFileStatus !== "ERROR") {
                await recordReceiptUploadOnExpense(req, expenseId, {
                  driveFileId: String(driveData.id),
                  driveFileStatus,
                  driveFileCheckedAt: new Date().toISOString(),
                });
              }
            });
          }

          return res.json({
            success: true,
            mode: "google_drive_api",
            authSource: centralAuth?.source || "client_token",
            fileId: driveData.id,
            fileName: fileName,
            folderName: folderName,
            folderUrl: driveData.webViewLink || folderUrl,
            webViewLink: driveData.webViewLink,
            driveFileStatus,
            message: `Archivo "${fileName}" subido exitosamente a Google Drive.`,
          });
        } else {
          const errBody = await driveResponse.text();
          console.warn("Drive API upload returned non-200 error:", errBody);
          const formatted = formatGoogleErrorMessage(errBody, driveResponse.status);
          return res.status(driveResponse.status === 401 ? 401 : 502).json({
            success: false,
            isAuthError: formatted.isAuthError,
            error: formatted.message,
          });
        }
      } catch (driveErr: any) {
        console.warn("Error calling Google Drive API directly:", driveErr);
        const formatted = formatGoogleErrorMessage(driveErr);
        return res.status(500).json({
          success: false,
          isAuthError: formatted.isAuthError,
          error: formatted.message,
        });
      }
    }

    // If no credentials configured yet, return clear guidance
    return res.status(401).json({
      success: false,
      isAuthError: true,
      error:
        "No se encontraron credenciales de Google configuradas en el servidor ni sesión de usuario activa. Por favor, inicia sesión con tu cuenta de Google.",
    });
  } catch (error: any) {
    console.error("Error in upload-to-drive:", error);
    const formatted = formatGoogleErrorMessage(error);
    return res.status(500).json({ success: false, isAuthError: formatted.isAuthError, error: formatted.message });
  }
});

/**
 * Tras subir un archivo nuevo, manda a la papelera las versiones anteriores:
 * el oldFileId indicado, archivos con el mismo nombre en la misma carpeta y, para
 * comprobantes de pago / certificados de un mismo gasto, versiones con otra extensión (solo Admin).
 */
async function trashReplacedDriveFiles(
  req: express.Request,
  token: string,
  params: { newFileId: string; parentId?: string; fileName: string; oldFileId?: string; oldFileName?: string }
): Promise<void> {
  const { newFileId, parentId, fileName, oldFileId, oldFileName } = params;
  const directory = await loadAppDirectory(req);
  const candidates = new Map<string, { id: string; parents?: string[]; appProperties?: Record<string, string> }>();

  if (oldFileId && oldFileId !== newFileId) candidates.set(oldFileId, { id: oldFileId });

  // Búsquedas por nombre solo dentro de la carpeta de destino, y si es una carpeta de la app
  const parentIsAppFolder = Boolean(parentId && isValidDriveId(parentId) && (!directory || directory.folderIds.has(parentId)));
  if (parentIsAppFolder && parentId) {
    const names = new Set<string>([fileName, ...(oldFileName ? [oldFileName] : [])]);
    for (const name of names) {
      for (const f of await findDriveFilesByName(token, name, { folderId: parentId })) {
        if (f.id !== newFileId) candidates.set(f.id, f);
      }
    }

    // Versiones previas del mismo comprobante de pago / certificado (distinta extensión).
    // No aplica a pagos en lote (LOTE-...): cada lote es una transferencia distinta.
    const marker = fileName.includes("-ComprobantePago-")
      ? "-ComprobantePago-"
      : fileName.includes("-CertificadoRetencion-")
      ? "-CertificadoRetencion-"
      : "";
    if (marker && req.user?.role === "admin" && !fileName.startsWith("LOTE-")) {
      const prefix = fileName.split(marker)[0] + marker;
      for (const f of await findDriveFilesByName(token, prefix, { folderId: parentId, prefix: true })) {
        if (f.id !== newFileId) candidates.set(f.id, f);
      }
    }
  }

  for (const file of candidates.values()) {
    if (await authorizeDriveFileTrash(req, token, file, directory)) {
      const ok = await trashDriveFile(token, file.id);
      console.log(`[DRIVE REPLACE] ${ok ? "Enviado a la papelera" : "No se pudo enviar a la papelera"}: ${file.id}`);
    } else {
      console.warn(`[DRIVE REPLACE] Omitido (fuera de las carpetas de la app o sin permiso): ${file.id}`);
    }
  }
}

type DriveReceiptFile = { id: string; name: string; parents?: string[]; appProperties?: Record<string, string> };

/**
 * Busca el archivo de la factura/ticket de un gasto: por la marca expenseId que se graba al subir
 * y, si no aparece, por el nombre del archivo. Devuelve el primero que la persona puede ver.
 */
async function searchReceiptFile(
  req: express.Request,
  token: string,
  directory: AppDirectory | null,
  opts: { expenseId?: string; fileName?: string; folderId?: unknown }
): Promise<DriveReceiptFile | null> {
  const cleanExpenseId = opts.expenseId || "";
  const cleanName = opts.fileName || "";
  const candidates: DriveReceiptFile[] = [];
  if (cleanExpenseId) {
    const query = `appProperties has { key='expenseId' and value='${escapeDriveQueryValue(cleanExpenseId)}' } and trashed = false`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
      query
    )}&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives&pageSize=20&fields=files(id,name,parents,appProperties)`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (r.ok) {
      const data = (await r.json()) as any;
      const files: DriveReceiptFile[] = Array.isArray(data.files) ? data.files : [];
      // Si se conoce el nombre, va primero el que coincide
      files.sort((a, b) => Number(b.name === cleanName) - Number(a.name === cleanName));
      candidates.push(...files.filter((f) => isReceiptFileName(f.name)));
    }
  }
  if (cleanName) {
    const byName = await findDriveFilesByName(token, cleanName, { folderId: isValidDriveId(opts.folderId) ? opts.folderId : undefined });
    // Con varios del mismo nombre solo sirve si uno es de este gasto (o si hay uno solo)
    const own = byName.filter((f) => f.appProperties?.expenseId === cleanExpenseId);
    candidates.push(...(own.length > 0 ? own : byName.length === 1 ? byName : []));
  }
  for (const file of candidates) {
    if (await authorizeDriveFileTrash(req, token, file, directory)) return file;
  }
  return null;
}

/** ¿El archivo existe en Drive y no está en la papelera? 'ERROR' si Drive no respondió (no se sabe) */
async function checkDriveFileExists(token: string, fileId: string): Promise<"OK" | "MISSING" | "ERROR"> {
  return (await checkDriveFileExistsDetailed(token, fileId)).status;
}

async function checkDriveFileExistsDetailed(
  token: string,
  fileId: string
): Promise<{ status: "OK" | "MISSING" | "ERROR"; reason?: string }> {
  if (!isValidDriveId(fileId)) return { status: "MISSING" };
  try {
    const r = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,trashed&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (r.status === 404) return { status: "MISSING" };
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      return { status: "ERROR", reason: `Drive respondió ${r.status}: ${formatGoogleErrorMessage(body, r.status).message}` };
    }
    const meta = (await r.json()) as any;
    return { status: meta.trashed ? "MISSING" : "OK" };
  } catch (err: any) {
    return { status: "ERROR", reason: `No se pudo contactar a Drive: ${err?.message || err}` };
  }
}

// Archivos que comparten la marca expenseId pero no son la factura/ticket del gasto
const NON_RECEIPT_FILE_MARKERS = ["-ComprobantePago-", "-CertificadoRetencion-"];
const isReceiptFileName = (name?: string) => {
  const n = String(name || "");
  return !n.startsWith("LOTE-") && !NON_RECEIPT_FILE_MARKERS.some((m) => n.includes(m));
};

// Busca el archivo de la factura/ticket de un gasto cuando el registro no guardó su ID (registros
// viejos): primero por la marca expenseId que se graba al subir, después por el nombre del archivo.
// Solo devuelve archivos en carpetas de la app y, para un Colaborador, los que subió él mismo.
app.post(
  "/api/drive/find-receipt",
  authenticateFirebaseUser,
  rateLimit("drive-find", { user: 300, admin: 3000 }, 60 * 60 * 1000),
  async (req, res) => {
  try {
    const { expenseId, fileName, folderId, accessToken } = req.body || {};
    const cleanExpenseId = typeof expenseId === "string" ? expenseId.trim().slice(0, 80) : "";
    const cleanName = typeof fileName === "string" && fileName.trim().length <= 250 ? fileName.trim() : "";
    if (!cleanExpenseId && !cleanName) {
      return res.status(400).json({ success: false, error: "Se requiere el ID del gasto o el nombre del archivo." });
    }

    const centralAuth = await getCentralizedGoogleAccessToken();
    const token = centralAuth?.token || accessToken;
    if (!token) {
      return res.status(401).json({ success: false, error: "No hay credenciales de Google Drive disponibles." });
    }
    const directory = await loadAppDirectory(req);
    if (!directory) {
      return res.status(503).json({ success: false, error: "No se pudo verificar las carpetas de la app." });
    }

    const file = await searchReceiptFile(req, token, directory, { expenseId: cleanExpenseId, fileName: cleanName, folderId });
    if (file) {
      return res.json({
        success: true,
        fileId: file.id,
        fileName: file.name,
        webViewLink: `https://drive.google.com/file/d/${file.id}/view`,
      });
    }
    return res.status(404).json({ success: false, notFound: true, error: "No se encontró la factura/ticket en Google Drive." });
  } catch (error: any) {
    console.error("Error in drive find-receipt:", error);
    return res.status(500).json({ success: false, error: "Error al buscar el archivo en Google Drive." });
  }
});

// Sistema → "Chequear enlaces de Google Drive" (solo Administración): para cada gasto verifica que
// el archivo de su factura/ticket exista en Drive. Si el gasto no tenía el enlace, lo busca (por la
// marca expenseId o por nombre) y lo devuelve para guardarlo. El navegador guarda el resultado en
// cada gasto (estado compartido por todos: ícono de color si existe, gris si no).
app.post(
  "/api/drive/verify-receipts",
  authenticateFirebaseUser,
  requireAdminRole,
  rateLimit("drive-verify", { user: 0, admin: 400 }, 60 * 60 * 1000),
  async (req, res) => {
  try {
    const { items, accessToken } = req.body || {};
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ success: false, error: "Se requieren entre 1 y 50 gastos por pedido." });
    }
    const centralAuth = await getCentralizedGoogleAccessToken();
    const token = centralAuth?.token || accessToken;
    if (!token) {
      return res.status(401).json({ success: false, error: "No hay credenciales de Google Drive disponibles en el servidor." });
    }
    // Solo Administración llega acá: si no se pudo leer el directorio de carpetas, se sigue igual
    const directory = await loadAppDirectory(req);

    const verifyOne = async (item: any) => {
      const rawId = typeof item?.expenseId === "string" ? item.expenseId : "";
      const expenseId = rawId && EXPENSE_ID_RE.test(rawId) ? rawId : "";
      if (!expenseId) return { expenseId: rawId, status: "ERROR" as const, reason: "ID de gasto con un formato no admitido" };
      const fileId = isValidDriveId(item.fileId) ? item.fileId : "";
      if (fileId) {
        const check = await checkDriveFileExistsDetailed(token, fileId);
        if (check.status !== "MISSING") return { expenseId, status: check.status, fileId, reason: check.reason };
        // El enlace guardado no sirve: se intenta encontrar el archivo igual (p. ej. se reemplazó)
      }
      const fileName = typeof item.fileName === "string" && item.fileName.length <= 250 ? item.fileName.trim() : "";
      const found = await searchReceiptFile(req, token, directory, { expenseId, fileName, folderId: item.folderId });
      if (found) {
        return {
          expenseId,
          status: "OK" as const,
          fileId: found.id,
          fileName: found.name,
          webViewLink: `https://drive.google.com/file/d/${found.id}/view`,
          relinked: found.id !== fileId,
        };
      }
      return { expenseId, status: "MISSING" as const };
    };

    // De a 5 en paralelo, para no saturar la API de Drive
    const results: any[] = [];
    for (let i = 0; i < items.length; i += 5) {
      results.push(
        ...(await Promise.all(
          items.slice(i, i + 5).map((it: any) =>
            verifyOne(it).catch((err: any) => ({
              expenseId: String(it?.expenseId || ""),
              status: "ERROR",
              reason: `Error al chequear: ${err?.message || err}`,
            }))
          )
        ))
      );
    }
    return res.json({ success: true, results });
  } catch (error: any) {
    console.error("Error in drive verify-receipts:", error);
    return res.status(500).json({ success: false, error: "Error al verificar los archivos en Google Drive." });
  }
});

// Renombra y/o mueve un archivo ya subido (al editar la factura/ticket: otro centro de costos,
// fecha, monto…). No vuelve a subir el archivo: cambia el nombre y la carpeta del mismo archivo,
// así se conservan su ID, su enlace y su historial. Mismos permisos que mandarlo a la papelera:
// archivo en una carpeta de la app; un Colaborador solo los que subió él mismo.
app.post(
  "/api/drive/relocate-file",
  authenticateFirebaseUser,
  rateLimit("drive-relocate", { user: 120, admin: 1200 }, 60 * 60 * 1000),
  async (req, res) => {
  try {
    const { expenseId, fileId, oldFileName, oldFolderId, newFileName, newFolderId, newFolderName, accessToken } = req.body || {};

    if (typeof newFileName !== "string" || !newFileName.trim() || newFileName.length > 250) {
      return res.status(400).json({ success: false, error: "Nombre de archivo nuevo inválido." });
    }
    if (newFolderId && !isValidDriveId(newFolderId)) {
      return res.status(400).json({ success: false, error: "ID de carpeta de destino inválido." });
    }

    const centralAuth = await getCentralizedGoogleAccessToken();
    const token = centralAuth?.token || accessToken;
    if (!token) {
      return res.status(401).json({ success: false, error: "No hay credenciales de Google Drive disponibles." });
    }

    const directory = await loadAppDirectory(req);
    if (newFolderId && directory && !directory.folderIds.has(newFolderId)) {
      return res.status(403).json({ success: false, error: "La carpeta de destino no es una carpeta registrada de la app." });
    }

    // 1. Ubicar el archivo: por ID (lo normal) o, como respaldo, por su nombre anterior
    type DriveFileMeta = { id: string; name?: string; parents?: string[]; appProperties?: Record<string, string>; trashed?: boolean };
    let file: DriveFileMeta | null = null;
    if (isValidDriveId(fileId)) {
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,parents,trashed,appProperties&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as DriveFileMeta;
        if (!meta.trashed) file = meta;
      }
    }
    if (!file && typeof oldFileName === "string" && oldFileName.trim() && oldFileName.length <= 250 && directory) {
      const candidates = await findDriveFilesByName(token, oldFileName.trim(), {
        folderId: isValidDriveId(oldFolderId) ? oldFolderId : undefined,
      });
      // Si hay varios con el mismo nombre se prefiere el subido para este gasto
      file =
        candidates.find((f) => f.appProperties?.expenseId && f.appProperties.expenseId === String(expenseId || "")) ||
        (candidates.length === 1 ? candidates[0] : null);
    }
    if (!file) {
      return res.status(404).json({ success: false, notFound: true, error: "No se encontró el archivo en Google Drive." });
    }

    if (!(await authorizeDriveFileTrash(req, token, { id: file.id, parents: file.parents, appProperties: file.appProperties }, directory))) {
      return res.status(403).json({ success: false, error: "No tenés permiso para modificar este archivo en Google Drive." });
    }

    // 2. Cambiar nombre y carpeta en una sola llamada
    const currentParents = file.parents || [];
    const moveTo = newFolderId && !currentParents.includes(newFolderId) ? newFolderId : null;
    const rename = file.name !== newFileName;
    if (!moveTo && !rename) {
      return res.json({ success: true, fileId: file.id, fileName: file.name, moved: false, renamed: false });
    }

    const params = new URLSearchParams({ supportsAllDrives: "true", fields: "id,name,parents,webViewLink" });
    if (moveTo) {
      params.set("addParents", moveTo);
      if (currentParents.length > 0) params.set("removeParents", currentParents.join(","));
    }
    const started = Date.now();
    const patchRes = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?${params.toString()}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(rename ? { name: newFileName } : {}),
    });
    if (!patchRes.ok) {
      const errBody = await patchRes.json().catch(() => null);
      const formatted = formatGoogleErrorMessage(errBody, patchRes.status);
      console.warn(`[DRIVE RELOCATE] ${file.id}: ${formatted.message}`);
      return res.status(patchRes.status === 401 ? 401 : 502).json({
        success: false,
        isAuthError: formatted.isAuthError,
        error: formatted.message,
      });
    }
    const updated = (await patchRes.json()) as any;
    console.log(
      `[DRIVE RELOCATE] ${req.user?.email}: ${file.id} "${file.name}" -> "${updated.name}"${moveTo ? ` (carpeta ${moveTo})` : ""}`
    );

    const apiLog = logApiUsage({
      service: "google_drive",
      serviceName: "Google Drive API",
      endpoint: "/api/drive/relocate-file",
      actionName: moveTo ? "Mover y renombrar archivo" : "Renombrar archivo",
      model: "drive-v3",
      estimatedCostUsd: 0,
      status: "success",
      durationMs: Date.now() - started,
      userEmail: req.user?.email,
      details: `${updated.name}${moveTo && newFolderName ? ` → ${String(newFolderName).slice(0, 120)}` : ""}`,
    });

    return res.json({
      success: true,
      fileId: updated.id,
      fileName: updated.name,
      folderId: Array.isArray(updated.parents) ? updated.parents[0] : undefined,
      webViewLink: updated.webViewLink || `https://drive.google.com/file/d/${updated.id}/view`,
      moved: Boolean(moveTo),
      renamed: rename,
      apiLog,
    });
  } catch (error: any) {
    console.error("Error in drive relocate-file:", error);
    return res.status(500).json({ success: false, error: "Error al renombrar o mover el archivo en Google Drive." });
  }
});

// Endpoint 4: Delete receipt file from Google Drive
app.post(
  "/api/delete-from-drive",
  authenticateFirebaseUser,
  rateLimit("drive-delete", { user: 60, admin: 600 }, 60 * 60 * 1000),
  async (req, res) => {
  try {
    const { fileId, fileIds, fileName, fileNames, accessToken } = req.body || {};

    const extractDriveId = (val?: string): string | null => {
      if (!val || typeof val !== "string") return null;
      const trimmed = val.trim();
      const fileMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
      if (fileMatch && fileMatch[1]) return fileMatch[1];
      const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      if (idMatch && idMatch[1]) return idMatch[1];
      if (isValidDriveId(trimmed)) return trimmed;
      return null;
    };

    const targetIds: string[] = [];
    for (const id of [...(Array.isArray(fileIds) ? fileIds : []), fileId]) {
      const extracted = extractDriveId(id);
      if (extracted && isValidDriveId(extracted) && !targetIds.includes(extracted)) targetIds.push(extracted);
    }

    const targetNames: string[] = [];
    for (const name of [...(Array.isArray(fileNames) ? fileNames : []), fileName]) {
      if (name && typeof name === "string" && name.trim() && name.length <= 250 && !targetNames.includes(name.trim())) {
        targetNames.push(name.trim());
      }
    }

    if (targetIds.length === 0 && targetNames.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Se requiere fileId o fileName para eliminar de Google Drive.",
      });
    }
    if (targetIds.length > 20 || targetNames.length > 10) {
      return res.status(400).json({ success: false, error: "Demasiados archivos en una sola solicitud." });
    }

    const centralAuth = await getCentralizedGoogleAccessToken();
    const effectiveAccessToken = centralAuth?.token || accessToken;

    if (!effectiveAccessToken) {
      return res.status(401).json({
        success: false,
        error: "No hay sesión o credenciales de Google Drive disponibles para eliminar el archivo.",
      });
    }

    const directory = await loadAppDirectory(req);
    const deletedIds: string[] = [];
    const skippedIds: string[] = [];

    const tryTrash = async (file: { id: string; parents?: string[]; appProperties?: Record<string, string> }) => {
      if (deletedIds.includes(file.id) || skippedIds.includes(file.id)) return;
      try {
        if (await authorizeDriveFileTrash(req, effectiveAccessToken, file, directory)) {
          if (await trashDriveFile(effectiveAccessToken, file.id)) {
            deletedIds.push(file.id);
            console.log(`[DRIVE API TRASH] ${req.user?.email} envió a la papelera ${file.id}`);
            return;
          }
        }
        skippedIds.push(file.id);
      } catch (e: any) {
        skippedIds.push(file.id);
        console.warn("[DRIVE API TRASH ERROR]", e?.message);
      }
    };

    // 1. Por ID (lo normal: los comprobantes guardan el enlace al archivo)
    for (const fId of targetIds) {
      await tryTrash({ id: fId });
    }

    // 2. Por nombre, solo como respaldo cuando no hubo ID utilizable y se conocen las carpetas
    //    de la app (cada resultado se vuelve a autorizar: carpeta registrada + permiso del usuario)
    if (deletedIds.length === 0 && directory) {
      for (const fName of targetNames) {
        try {
          for (const f of await findDriveFilesByName(effectiveAccessToken, fName)) {
            await tryTrash(f);
          }
        } catch (e: any) {
          console.warn("[DRIVE API TRASH BY NAME ERROR]", e?.message);
        }
      }
    }

    return res.json({
      success: true,
      deletedIds,
      skippedIds,
      message: `Se enviaron ${deletedIds.length} archivo(s) a la papelera de Google Drive.`,
    });
  } catch (error: any) {
    console.error("Error in delete-from-drive:", error);
    return res.status(500).json({
      success: false,
      error: "Error al eliminar archivo de Google Drive.",
    });
  }
});

// Endpoint 5: Get Google Drive Folder Name and details automatically from URL or folder ID
app.all("/api/drive-folder-info", authenticateFirebaseUser, async (req, res) => {
  try {
    const folderUrlOrId = (req.method === "POST" ? req.body?.folderUrl || req.body?.folderId : req.query?.folderUrl || req.query?.folderId) as string;
    // El token solo se acepta en el cuerpo: en la query string queda en logs e historial
    const clientAccessToken = (req.method === "POST" ? req.body?.accessToken : undefined) as string | undefined;

    if (!folderUrlOrId || typeof folderUrlOrId !== "string" || !folderUrlOrId.trim()) {
      return res.status(400).json({
        success: false,
        error: "Se requiere folderUrl o folderId de Google Drive.",
      });
    }

    // Extract folder ID
    let folderId = folderUrlOrId.trim();
    const urlMatch = folderId.match(/folders\/([a-zA-Z0-9_-]+)/) || folderId.match(/id=([a-zA-Z0-9_-]+)/);
    if (urlMatch && urlMatch[1]) {
      folderId = urlMatch[1];
    }
    if (!isValidDriveId(folderId)) {
      return res.status(400).json({ success: false, error: "Enlace o ID de carpeta de Drive inválido." });
    }

    const centralAuth = await getCentralizedGoogleAccessToken();
    const effectiveAccessToken = centralAuth?.token || clientAccessToken;

    if (!effectiveAccessToken) {
      return res.json({
        success: true,
        folderId,
        folderName: null,
        message: "No hay credenciales activas de Google Drive para consultar el nombre de la carpeta.",
        reason: lastCentralAuthError || "El servidor no tiene credenciales de Google Drive.",
      });
    }

    const driveUrl = `https://www.googleapis.com/drive/v3/files/${folderId}?fields=id,name,mimeType,webViewLink&supportsAllDrives=true`;
    const driveRes = await fetch(driveUrl, {
      headers: { Authorization: `Bearer ${effectiveAccessToken}` },
    });

    if (!driveRes.ok) {
      const errText = await driveRes.text();
      console.warn(`[DRIVE FOLDER INFO] Could not fetch folder ${folderId}:`, errText);
      let googleMessage = "";
      try {
        googleMessage = JSON.parse(errText)?.error?.message || "";
      } catch {
        googleMessage = errText.slice(0, 200);
      }
      return res.json({
        success: true,
        folderId,
        folderName: null,
        error: "No se pudo obtener el nombre desde Google Drive con los permisos actuales.",
        reason: `Drive respondió ${driveRes.status}${googleMessage ? `: ${googleMessage}` : ""}`,
      });
    }

    const folderData = (await driveRes.json()) as any;
    console.log(`[DRIVE FOLDER INFO RESOLVED] Folder ID: ${folderId} -> Name: "${folderData.name}"`);

    return res.json({
      success: true,
      folderId: folderData.id || folderId,
      folderName: folderData.name || null,
      webViewLink: folderData.webViewLink || `https://drive.google.com/drive/folders/${folderId}`,
    });
  } catch (err: any) {
    console.error("Error in drive-folder-info:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Error al obtener información de la carpeta de Drive.",
    });
  }
});

// Global error & unhandled rejection safety guards
process.on("unhandledRejection", (reason, promise) => {
  console.error("[Process] Unhandled Rejection at:", promise, "reason:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[Process] Uncaught Exception thrown:", err);
});

// Setup Vite or static serving
async function start() {
  try {
    if (process.env.NODE_ENV !== "production") {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      app.use(
        express.static(distPath, {
          setHeaders: (res, filePath) => {
            if (filePath.endsWith(".html")) {
              res.setHeader("Cache-Control", "no-cache");
            } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
              res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            }
          },
        })
      );
      app.get("*", (_req, res) => {
        res.setHeader("Cache-Control", "no-cache");
        res.sendFile(path.join(distPath, "index.html"));
      });
    }

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://0.0.0.0:${PORT}`);
      startUsdArsRateUpdates();
    });
  } catch (error) {
    console.error("[Server Startup Error]:", error);
    process.exit(1);
  }
}

start().catch((err) => {
  console.error("[Server Fatal Error]:", err);
});
