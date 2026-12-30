// Google Workspace integration for Gmail API and Google Drive API
import { Expense, CostCenter, UserProfile, UserBankDetails, AppUserRecord, DriveSettings, VendorChangeRequest } from '../types';
import { generateDriveFileName, formatCurrency, formatDate, escapeHtml } from './helpers';
import { VENDOR_FIELD_LABELS, SENSITIVE_VENDOR_FIELDS, getVendorFieldValue } from './vendorChanges';
import { syncApiLogToCloud } from './apiUsageLogger';
import { authFetch, authPostJsonWithProgress } from './authFetch';
import { finishUpload, startUpload, updateUploadProgress } from './uploadTracker';
import firebaseConfig from '../../firebase-applet-config.json';
import { signInWithPopup, GoogleAuthProvider } from 'firebase/auth';
import { auth, db } from '../lib/firebase';
import { collection, getDocs, query, where } from 'firebase/firestore';

const CUSTOM_CLIENT_ID_KEY = 'isf_custom_google_client_id';
const DEFAULT_CLIENT_ID =
  firebaseConfig?.oAuthClientId ||
  '50454054524-sd319a8otrbj57urqd8766f2baj9mv96.apps.googleusercontent.com';

export function getGoogleClientId(): string {
  try {
    const saved = localStorage.getItem(CUSTOM_CLIENT_ID_KEY);
    if (saved && saved.trim()) return saved.trim();
  } catch {}
  return DEFAULT_CLIENT_ID;
}

export function saveGoogleClientId(clientId: string) {
  try {
    if (clientId && clientId.trim()) {
      localStorage.setItem(CUSTOM_CLIENT_ID_KEY, clientId.trim());
    } else {
      localStorage.removeItem(CUSTOM_CLIENT_ID_KEY);
    }
  } catch (e) {
    console.warn('Error saving Google Client ID:', e);
  }
}

export const GOOGLE_OAUTH_CLIENT_ID = getGoogleClientId();
// Scopes de autenticación para usuarios: Únicamente identidad y perfil básico.
// Todas las operaciones de Google Drive y Gmail se realizan de forma centralizada en el servidor en nombre de la cuenta institucional central (la del refresh token).
export const GOOGLE_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

const TOKEN_STORAGE_KEY = 'isf_google_workspace_token';
const USER_STORAGE_KEY = 'isf_google_workspace_user';

declare global {
  interface Window {
    google?: any;
  }
}

export interface GoogleWorkspaceUser {
  email: string;
  name: string;
  picture?: string;
}

export function getStoredWorkspaceToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveStoredWorkspaceToken(token: string | null) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch (e) {
    console.warn('Error saving Google token:', e);
  }
}

export function getStoredWorkspaceUser(): GoogleWorkspaceUser | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Initiates the Google OAuth popup to request permissions for Gmail and Google Drive
 */
export async function requestGoogleWorkspaceAuth(): Promise<{ accessToken: string; user?: GoogleWorkspaceUser }> {
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    provider.addScope('email');
    provider.addScope('profile');

    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken || '';
    if (accessToken) {
      saveStoredWorkspaceToken(accessToken);
    }

    const user: GoogleWorkspaceUser = {
      email: result.user.email || '',
      name: result.user.displayName || (result.user.email ? result.user.email.split('@')[0] : ''),
      picture: result.user.photoURL || undefined,
    };

    if (user.email) {
      try {
        localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
      } catch {}
    }

    return { accessToken, user };
  } catch (err: any) {
    console.error('Error in requestGoogleWorkspaceAuth:', err);
    throw err;
  }
}

/**
 * Extracts Google Drive Folder ID from a sharing URL or ID string
 */
export interface DriveTargetFolder {
  id?: string;
  name?: string;
  url?: string;
}

export const DEFAULT_PAYMENTS_FOLDER_NAME = 'Comprobantes de Pago y Retenciones';

/**
 * Carpeta de destino para comprobantes de pago y certificados de retención.
 * Si no está configurada devuelve undefined y la subida usa la carpeta del centro de costos.
 */
export function getPaymentsFolderTarget(settings?: DriveSettings | null): DriveTargetFolder | undefined {
  if (!settings) return undefined;
  const id = settings.paymentsFolderId || extractDriveFolderId(settings.paymentsFolderUrl) || undefined;
  if (!id) return undefined;
  return {
    id,
    name: settings.paymentsFolderName || DEFAULT_PAYMENTS_FOLDER_NAME,
    url: settings.paymentsFolderUrl || `https://drive.google.com/drive/folders/${id}`,
  };
}

export function extractDriveFolderId(driveUrlOrFolder?: string): string | null {
  if (!driveUrlOrFolder) return null;
  const match = driveUrlOrFolder.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) {
    return match[1];
  }
  // Check if it's already a raw ID
  if (/^[a-zA-Z0-9_-]{20,50}$/.test(driveUrlOrFolder.trim())) {
    return driveUrlOrFolder.trim();
  }
  return null;
}

/**
 * Extracts Google Drive File ID from a view/preview sharing URL or ID string
 */
export function extractDriveFileId(driveUrlOrFile?: string): string | null {
  if (!driveUrlOrFile) return null;
  const trimmed = driveUrlOrFile.trim();
  const fileMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (fileMatch && fileMatch[1]) return fileMatch[1];
  const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idMatch && idMatch[1]) return idMatch[1];
  if (/^[a-zA-Z0-9_-]{20,60}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Uploads a receipt image/PDF to Google Drive in the specific Cost Center's folder
 */
export async function uploadReceiptToGoogleDrive(params: {
  expense: Expense;
  costCenter?: CostCenter;
  fileBase64?: string;
  accessToken?: string;
  customFileName?: string;
  folderId?: string;
  oldFileId?: string;
  oldFileName?: string;
  // Carpeta de destino que reemplaza a la del centro de costos
  // (p. ej. la carpeta única de comprobantes de pago y retenciones)
  targetFolder?: DriveTargetFolder;
}): Promise<{
  success: boolean;
  fileId?: string;
  fileName?: string;
  folderName?: string;
  webViewLink?: string;
  /** Verificación del servidor después de subir: el archivo existe en Drive */
  driveFileStatus?: 'OK' | 'MISSING' | 'ERROR';
  message?: string;
  error?: string;
}> {
  const {
    expense,
    costCenter,
    fileBase64,
    accessToken: explicitToken,
    customFileName,
    folderId: explicitFolderId,
    oldFileId,
    oldFileName,
    targetFolder,
  } = params;
  const token = explicitToken || getStoredWorkspaceToken();

  const fileData = fileBase64 || expense.receiptImage;
  if (!fileData) {
    return {
      success: false,
      error: 'No hay archivo adjunto (PDF o imagen) para subir.',
    };
  }

  const costCenterCode = costCenter?.code || 'GADM';
  const folderName =
    targetFolder?.name || costCenter?.driveFolder || `${expense.project || 'General'} 2026`;
  const folderUrl =
    targetFolder?.url ||
    costCenter?.driveUrl ||
    `https://drive.google.com/drive/search?q=${encodeURIComponent(folderName)}`;
  const folderId =
    explicitFolderId ||
    targetFolder?.id ||
    (targetFolder ? extractDriveFolderId(targetFolder.url) : null) ||
    // El enlace del centro de costos manda sobre un ID guardado aparte (puede ser de la carpeta vieja)
    extractDriveFolderId(costCenter?.driveUrl) ||
    costCenter?.driveFolderId ||
    extractDriveFolderId(folderUrl);

  let fileExt = 'png';
  if (expense.receiptFileName?.toLowerCase().endsWith('.pdf') || fileData.startsWith('data:application/pdf') || fileData.startsWith('JVBERi0')) {
    fileExt = 'pdf';
  } else if (expense.receiptFileName?.toLowerCase().endsWith('.jpg') || expense.receiptFileName?.toLowerCase().endsWith('.jpeg')) {
    fileExt = 'jpg';
  }

  const baseFileName = customFileName || generateDriveFileName(expense, costCenter ? [costCenter] : []);
  const standardizedFileName = baseFileName.includes('.') ? baseFileName : `${baseFileName}.${fileExt}`;

  // La factura/ticket (no un comprobante de pago ni un certificado) se muestra en la barra de
  // progreso y el servidor la deja registrada en el gasto aunque se cierre la app antes de terminar
  const isReceipt = !targetFolder && !customFileName;
  const trackId = `receipt-${expense.id}`;
  if (isReceipt) startUpload(trackId, expense.vendor || 'Factura/ticket');

  try {
    const response = await authPostJsonWithProgress(
      '/api/upload-to-drive',
      {
        expenseId: expense.id,
        fileName: standardizedFileName,
        folderName,
        folderUrl,
        folderId,
        costCenterCode,
        fileBase64: fileData,
        accessToken: token,
        oldFileId,
        oldFileName,
        recordOnExpense: isReceipt,
      },
      isReceipt ? (loaded, total) => updateUploadProgress(trackId, loaded, total) : undefined
    );

    const data = response.data || {};
    if (!response.ok || !data.success) {
      if (response.status === 401 || data.isAuthError) {
        saveStoredWorkspaceToken(null);
      }
      throw new Error(data.error || 'Error al subir a Google Drive');
    }

    if (data.apiLog) {
      syncApiLogToCloud(data.apiLog).catch(() => {});
    }
    if (isReceipt) finishUpload(trackId, true);

    return {
      success: true,
      fileId: data.fileId,
      fileName: data.fileName || standardizedFileName,
      folderName: data.folderName || folderName,
      // Siempre el enlace al ARCHIVO; sin ID no se inventa uno (antes se usaba la carpeta)
      webViewLink: data.fileId ? `https://drive.google.com/file/d/${data.fileId}/view` : undefined,
      driveFileStatus: data.driveFileStatus,
      message: data.message,
    };
  } catch (err: any) {
    console.error('Drive upload failure:', err);
    if (isReceipt) finishUpload(trackId, false, err?.message);
    return {
      success: false,
      error: err.message || 'Error de red al comunicarse con Google Drive.',
    };
  }
}

/**
 * Deletes a receipt file from Google Drive by fileId(s) or fileName(s)
 */
export async function deleteReceiptFromGoogleDrive(params: {
  fileId?: string;
  fileIds?: string[];
  fileName?: string;
  fileNames?: string[];
  folderName?: string;
  accessToken?: string;
}): Promise<{
  success: boolean;
  deletedIds?: string[];
  message?: string;
  error?: string;
}> {
  const { fileId, fileIds, fileName, fileNames, folderName, accessToken: explicitToken } = params;
  const token = explicitToken || getStoredWorkspaceToken();

  try {
    const response = await authFetch('/api/delete-from-drive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileId,
        fileIds,
        fileName,
        fileNames,
        folderName,
        accessToken: token,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      if (response.status === 401 || data.isAuthError) {
        saveStoredWorkspaceToken(null);
      }
      throw new Error(data.error || 'Error al eliminar archivo de Google Drive');
    }

    return {
      success: true,
      deletedIds: data.deletedIds,
      message: data.message,
    };
  } catch (err: any) {
    console.warn('Drive deletion error:', err);
    return {
      success: false,
      error: err.message || 'Error al conectar con Google Drive para eliminar el archivo.',
    };
  }
}

/**
 * Replaces a receipt file in Google Drive: deletes the old file and uploads the new file into the same Cost Center folder
 */
export async function replaceReceiptInGoogleDrive(params: {
  expense: Expense;
  costCenter?: CostCenter;
  newFileBase64: string;
  newFileName?: string;
  accessToken?: string;
}): Promise<{
  success: boolean;
  fileId?: string;
  fileName?: string;
  folderName?: string;
  webViewLink?: string;
  driveFileStatus?: 'OK' | 'MISSING' | 'ERROR';
  message?: string;
  error?: string;
}> {
  const { expense, costCenter, newFileBase64, newFileName, accessToken: explicitToken } = params;
  const token = explicitToken || getStoredWorkspaceToken();

  const costCenterCode = costCenter?.code || 'GADM';
  const folderName = costCenter?.driveFolder || `${expense.project || 'General'} 2026`;
  const folderUrl = costCenter?.driveUrl || `https://drive.google.com/drive/search?q=${encodeURIComponent(folderName)}`;
  const folderId = extractDriveFolderId(costCenter?.driveUrl) || costCenter?.driveFolderId || extractDriveFolderId(folderUrl);

  let fileExt = 'png';
  if (newFileName?.toLowerCase().endsWith('.pdf') || newFileBase64.startsWith('data:application/pdf') || newFileBase64.startsWith('JVBERi0')) {
    fileExt = 'pdf';
  } else if (newFileName?.toLowerCase().endsWith('.jpg') || newFileName?.toLowerCase().endsWith('.jpeg')) {
    fileExt = 'jpg';
  }

  const baseFileName = generateDriveFileName(expense, costCenter ? [costCenter] : []);
  const standardizedFileName = baseFileName.includes('.') ? baseFileName : `${baseFileName}.${fileExt}`;

  const oldFileId = expense.driveFileId || extractDriveFileId(expense.driveUploadedUrl) || undefined;
  const oldFileName = expense.driveUploadedFileName || (expense.driveUploadedUrl ? standardizedFileName : undefined);

  try {
    const response = await authFetch('/api/upload-to-drive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expenseId: expense.id,
        fileName: standardizedFileName,
        folderName,
        folderUrl,
        folderId,
        costCenterCode,
        fileBase64: newFileBase64,
        accessToken: token,
        oldFileId,
        oldFileName,
        recordOnExpense: true,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      if (response.status === 401 || data.isAuthError) {
        saveStoredWorkspaceToken(null);
      }
      throw new Error(data.error || 'Error al reemplazar en Google Drive');
    }

    if (data.apiLog) {
      syncApiLogToCloud(data.apiLog).catch(() => {});
    }

    return {
      success: true,
      fileId: data.fileId,
      fileName: data.fileName || standardizedFileName,
      folderName: data.folderName || folderName,
      webViewLink: data.fileId
        ? `https://drive.google.com/file/d/${data.fileId}/view`
        : folderUrl,
      driveFileStatus: data.driveFileStatus,
      message: data.message,
    };
  } catch (err: any) {
    console.error('Drive replacement failure:', err);
    return {
      success: false,
      error: err.message || 'Error al reemplazar el archivo en Google Drive.',
    };
  }
}

/**
 * Enlace que se MUESTRA para abrir la factura/ticket: el del archivo, salvo que el último chequeo
 * haya dado que no está en Drive (estado guardado en el gasto, el mismo para todos).
 * null = ícono gris.
 */
export function getVisibleReceiptDriveUrl(
  expense: Pick<Expense, 'driveFileId' | 'driveUploadedUrl' | 'driveFileStatus'>
): string | null {
  if (expense.driveFileStatus === 'MISSING') return null;
  return getReceiptDriveFileUrl(expense);
}

/**
 * Enlace directo al ARCHIVO de la factura/ticket en Drive (nunca a la carpeta).
 * Devuelve null si el gasto no tiene guardado el archivo (o lo guardado es una carpeta).
 */
export function getReceiptDriveFileUrl(expense: Pick<Expense, 'driveFileId' | 'driveUploadedUrl'>): string | null {
  const fileId = expense.driveFileId || extractDriveFileId(expense.driveUploadedUrl);
  return fileId ? `https://drive.google.com/file/d/${fileId}/view` : null;
}

/**
 * Busca en Drive el archivo de la factura/ticket de un gasto que no tiene guardado su ID
 * (registros viejos). Devuelve los datos para guardar en el gasto, o null si no se encontró.
 */
export async function findReceiptInGoogleDrive(
  expense: Expense,
  costCenters: CostCenter[] = []
): Promise<Pick<Expense, 'driveFileId' | 'driveUploadedUrl' | 'driveUploadedFileName'> | null> {
  const cc = costCenters.find((c) => c.name.toLowerCase() === (expense.project || '').trim().toLowerCase());
  try {
    const response = await authFetch('/api/drive/find-receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expenseId: expense.id,
        fileName: expense.driveUploadedFileName,
        folderId: costCenterFolderId(cc) || undefined,
        accessToken: getStoredWorkspaceToken(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.fileId) return null;
    return {
      driveFileId: data.fileId,
      driveUploadedUrl: data.webViewLink || `https://drive.google.com/file/d/${data.fileId}/view`,
      driveUploadedFileName: data.fileName || expense.driveUploadedFileName,
    };
  } catch {
    return null;
  }
}

export interface DriveReceiptCheckResult {
  expenseId: string;
  status: 'OK' | 'MISSING' | 'ERROR';
  fileId?: string;
  fileName?: string;
  webViewLink?: string;
  /** El archivo se encontró por búsqueda: hay que guardar el enlace nuevo en el gasto */
  relinked?: boolean;
  /** Por qué no se pudo chequear (status ERROR) */
  reason?: string;
}

/**
 * Chequea en Drive el archivo de la factura/ticket de cada gasto (solo Administración), de a
 * tandas. onProgress informa cuántos van. Si un gasto no tenía enlace, el servidor lo busca.
 */
export async function verifyReceiptsInGoogleDrive(
  expenses: Expense[],
  costCenters: CostCenter[],
  onProgress?: (done: number, total: number) => void
): Promise<DriveReceiptCheckResult[]> {
  const BATCH = 25;
  const results: DriveReceiptCheckResult[] = [];
  for (let i = 0; i < expenses.length; i += BATCH) {
    const chunk = expenses.slice(i, i + BATCH);
    const items = chunk.map((e) => {
      const cc = costCenters.find((c) => c.name.toLowerCase() === (e.project || '').trim().toLowerCase());
      return {
        expenseId: e.id,
        fileId: e.driveFileId || extractDriveFileId(e.driveUploadedUrl) || undefined,
        fileName: e.driveUploadedFileName,
        folderId: costCenterFolderId(cc) || undefined,
      };
    });
    try {
      const response = await authFetch('/api/drive/verify-receipts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, accessToken: getStoredWorkspaceToken() }),
      });
      const isJson = (response.headers.get('content-type') || '').includes('application/json');
      const data = isJson ? await response.json().catch(() => ({})) : {};
      if (!isJson) {
        // Respondió una página en lugar de datos: el servidor publicado no tiene esta función
        throw new Error(
          `El servidor respondió ${response.status} sin datos: probablemente no está publicada la última versión (volvé a publicar en AI Studio).`
        );
      }
      if (!response.ok || !data.success) {
        throw new Error(`${data.error || 'No se pudo chequear en Google Drive.'} (código ${response.status})`);
      }
      results.push(...(data.results as DriveReceiptCheckResult[]));
    } catch (err: any) {
      // Una tanda que falla no corta el chequeo: esos gastos quedan como "no se pudo chequear"
      const reason = err?.message || String(err);
      console.warn('[Drive check]', reason);
      results.push(...chunk.map((e) => ({ expenseId: e.id, status: 'ERROR' as const, reason })));
    }
    onProgress?.(Math.min(i + BATCH, expenses.length), expenses.length);
  }
  return results;
}

/** Carpeta de Drive de un centro de costos (ID), si está configurada */
function costCenterFolderId(costCenter?: CostCenter): string | null {
  return extractDriveFolderId(costCenter?.driveUrl) || costCenter?.driveFolderId || null;
}

/** Extensión del archivo ya subido (".pdf", ".jpg"…), para conservarla al renombrar */
function driveFileExtension(fileName?: string): string {
  const match = /\.([a-z0-9]{2,5})$/i.exec(fileName || '');
  return match ? `.${match[1].toLowerCase()}` : '';
}

/**
 * Al editar una factura/ticket ya subida a Drive: si cambió el centro de costos, la fecha, el monto
 * o la persona que la cargó, el archivo tiene que llamarse distinto y, si cambió el centro de costos,
 * estar en la carpeta del nuevo. Esta función mueve y renombra el MISMO archivo (no lo vuelve a subir).
 *
 * Devuelve los datos de Drive actualizados para guardar en el gasto, o `unchanged` si no hacía falta.
 */
export async function relocateReceiptInGoogleDrive(params: {
  previous: Expense;
  updated: Expense;
  costCenters: CostCenter[];
}): Promise<
  | { status: 'unchanged' | 'no-file' }
  | { status: 'success'; moved: boolean; renamed: boolean; fields: Partial<Expense> }
  | { status: 'error'; error: string }
> {
  const { previous, updated, costCenters } = params;
  const fileId = previous.driveFileId || extractDriveFileId(previous.driveUploadedUrl) || undefined;
  const oldFileName = previous.driveUploadedFileName;
  if (!fileId && !oldFileName) return { status: 'no-file' };

  const findCc = (project?: string) =>
    costCenters.find((c) => c.name.toLowerCase() === (project || '').trim().toLowerCase());
  const oldCc = findCc(previous.project);
  const newCc = findCc(updated.project);

  const extension = driveFileExtension(oldFileName) || driveFileExtension(previous.receiptFileName) || '.pdf';
  const newFileName = `${generateDriveFileName(updated, newCc ? [newCc] : [])}${extension}`;
  const oldFolderId = costCenterFolderId(oldCc);
  const newFolderId = costCenterFolderId(newCc);
  const folderChanged = Boolean(newFolderId && newFolderId !== oldFolderId);

  if (newFileName === oldFileName && !folderChanged) return { status: 'unchanged' };

  try {
    const response = await authFetch('/api/drive/relocate-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expenseId: previous.id,
        fileId,
        oldFileName,
        oldFolderId: oldFolderId || undefined,
        newFileName,
        newFolderId: newFolderId || undefined,
        newFolderName: newCc?.driveFolder || updated.project,
        accessToken: getStoredWorkspaceToken(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      if (response.status === 401 || data.isAuthError) saveStoredWorkspaceToken(null);
      return { status: 'error', error: data.error || 'No se pudo actualizar el archivo en Google Drive.' };
    }
    if (data.apiLog) syncApiLogToCloud(data.apiLog).catch(() => {});

    const fields: Partial<Expense> = {
      driveFileId: data.fileId || fileId,
      driveUploadedFileName: data.fileName || newFileName,
      driveUploadedUrl: data.webViewLink || previous.driveUploadedUrl,
      driveUploadStatus: 'SUCCESS',
    };
    if (data.moved) {
      fields.driveFolderTarget = newCc?.driveFolder || `${updated.project || 'General'}`;
      if (newCc?.driveUrl) fields.driveFolderUrl = newCc.driveUrl;
    }
    return { status: 'success', moved: Boolean(data.moved), renamed: Boolean(data.renamed), fields };
  } catch (err: any) {
    return { status: 'error', error: err?.message || 'Error de red al comunicarse con Google Drive.' };
  }
}

import { resolveEmailCcRecipients } from './emailCc';

/**
 * Sends a real email through the Gmail API in the name of the connected Google account
 */
export async function sendGmailMessage(params: {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  bodyHtml: string;
  fromName?: string;
  accessToken?: string;
  attachments?: Array<{
    filename: string;
    contentType?: string;
    base64: string;
  }>;
}): Promise<{
  success: boolean;
  messageId?: string;
  mode?: string;
  message?: string;
  error?: string;
}> {
  const { to, cc, bcc, subject, bodyHtml, fromName, accessToken: explicitToken, attachments } = params;
  const token = explicitToken || getStoredWorkspaceToken();

  const payload = JSON.stringify({
    to,
    cc,
    bcc,
    subject,
    bodyHtml,
    fromName: fromName || 'ISF Finanzas',
    accessToken: token,
    attachments,
  });

  // Attempt 1: Call backend /api/send-email (supports centralized service account & institutional sender)
  try {
    let response = await authFetch('/api/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    }).catch(async (fetchErr) => {
      // If network glitch or container waking up, retry once after 500ms
      console.warn('[Gmail] Initial /api/send-email fetch attempt notice:', fetchErr?.message);
      await new Promise((r) => setTimeout(r, 500));
      return authFetch('/api/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
    });

    if (response && response.ok) {
      const data = await response.json();
      if (data.success) {
        if (data.apiLog) {
          syncApiLogToCloud(data.apiLog).catch(() => {});
        }
        return {
          success: true,
          messageId: data.messageId,
          mode: data.mode,
          message: data.message,
        };
      }
      throw new Error(data.error || 'Error al despachar el correo');
    }

    // If 401, check if token expired
    if (response && response.status === 401) {
      saveStoredWorkspaceToken(null);
    }

    // Error del servidor (sin permiso para ese destinatario, límite de envíos, Gmail rechazó, etc.)
    if (response && !response.ok) {
      const errData = await response.json().catch(() => null);
      throw new Error(errData?.error || `Error ${response.status} al enviar el correo`);
    }
  } catch (err: any) {
    console.warn('[Gmail] Backend /api/send-email attempt failed:', err?.message || err);

    // Fallback: If user has a direct Google OAuth access token, attempt direct Gmail API client-side
    if (token && typeof token === 'string' && token.startsWith('ya29.')) {
      try {
        const recipientArray = (Array.isArray(to) ? to : [to]).filter(Boolean).map((e) => String(e).trim());
        const recipientString = recipientArray.join(', ');
        const ccArray = (Array.isArray(cc) ? cc : [cc])
          .filter(Boolean)
          .map((e) => String(e).trim())
          .filter((e) => !recipientArray.includes(e));
        const ccString = ccArray.join(', ');
        const bccArray = (Array.isArray(bcc) ? bcc : [bcc]).filter(Boolean).map((e) => String(e).trim());
        const bccString = bccArray.join(', ');

        const utf8Subject = `=?utf-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`;
        const baseHeaders = [
          `To: ${recipientString}`,
          ...(ccString ? [`Cc: ${ccString}`] : []),
          ...(bccString ? [`Bcc: ${bccString}`] : []),
          `Subject: ${utf8Subject}`,
          'MIME-Version: 1.0',
        ];

        let rawMime = '';
        if (attachments && attachments.length > 0) {
          const boundary = `boundary_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
          const parts = [
            ...baseHeaders,
            `Content-Type: multipart/mixed; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Type: text/html; charset=utf-8',
            'Content-Transfer-Encoding: 7bit',
            '',
            bodyHtml,
            '',
          ];
          for (const att of attachments) {
            if (att && att.base64 && att.filename) {
              const cleanBase64 = att.base64.includes('base64,') ? att.base64.split('base64,')[1] : att.base64;
              const contentType = att.contentType || (att.filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
              parts.push(
                `--${boundary}`,
                `Content-Type: ${contentType}; name="${att.filename}"`,
                'Content-Transfer-Encoding: base64',
                `Content-Disposition: attachment; filename="${att.filename}"`,
                '',
                cleanBase64,
                ''
              );
            }
          }
          parts.push(`--${boundary}--`);
          rawMime = parts.join('\r\n');
        } else {
          rawMime = [...baseHeaders, 'Content-Type: text/html; charset=utf-8', '', bodyHtml].join('\r\n');
        }

        const encodedMessage = btoa(unescape(encodeURIComponent(rawMime)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');

        const directRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw: encodedMessage }),
        });

        if (directRes.ok) {
          const directData = await directRes.json();
          return {
            success: true,
            messageId: directData.id,
            mode: 'client_direct_gmail',
            message: `Correo enviado exitosamente a ${recipientString} vía Gmail directo.`,
          };
        }
      } catch (directErr: any) {
        console.warn('[Gmail] Direct client Gmail API fallback notice:', directErr?.message);
      }
    }

    console.error('Gmail send error:', err?.message || err);
    return {
      success: false,
      error: err?.message || 'No se pudo enviar el correo vía Gmail API.',
    };
  }

  return {
    success: false,
    error: 'No se pudo enviar el correo vía Gmail API.',
  };
}

/**
 * Checks if the backend server has a centralized Google Service Account or Refresh Token configured
 */
export async function checkCentralizedDriveStatus(): Promise<{
  configured: boolean;
  source: string | null;
  message?: string;
}> {
  try {
    const res = await authFetch('/api/drive/status');
    if (res.ok) {
      return await res.json();
    }
  } catch (e) {
    console.warn('Could not check centralized drive status:', e);
  }
  return { configured: false, source: null };
}

/**
 * Sends an automated summary confirmation email to the submitter after uploading expense receipts
 */
export async function sendReceiptUploadConfirmationEmail(params: {
  expenses: Expense[];
  currentUser?: UserProfile | null;
  customRecipientEmail?: string;
  costCenters?: CostCenter[];
  appUsers?: AppUserRecord[];
  explicitCc?: string | string[];
  accessToken?: string;
}): Promise<{
  success: boolean;
  messageId?: string;
  message?: string;
  error?: string;
}> {
  const { expenses, currentUser, customRecipientEmail, costCenters, appUsers, explicitCc, accessToken } = params;
  if (!expenses || expenses.length === 0) {
    return { success: false, error: 'No hay facturas/tickets para notificar.' };
  }

  // Determine recipient email and submitter name
  const firstExpense = expenses[0];
  const recipientEmail = customRecipientEmail || firstExpense.submittedByEmail || currentUser?.email || '';
  if (!recipientEmail) {
    return { success: false, error: 'No hay destinatario para la confirmación.' };
  }

  const recipientName =
    firstExpense.submittedByName ||
    currentUser?.name ||
    recipientEmail.split('@')[0] ||
    'Colaborador';

  const ccRecipients = resolveEmailCcRecipients({
    toEmail: recipientEmail,
    expenses,
    costCenters,
    appUsers,
    explicitCc,
  });

  const count = expenses.length;
  const totalAmount = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);
  const formattedTotal = formatCurrency(totalAmount, 'ARS');

  const subject =
    count === 1
      ? `[ISF Finanzas] Factura/ticket cargada: ${firstExpense.vendor || 'Gasto'} (${formatCurrency(firstExpense.amount || 0, firstExpense.currency)})`
      : `[ISF Finanzas] Resumen de ${count} facturas/tickets cargadas (${formattedTotal})`;

  // Build rows HTML
  const rowsHtml = expenses
    .map((exp, idx) => {
      const cleanType = (exp.paymentType || exp.paymentMethod || '').trim().toUpperCase();
      const isVendorPayment =
        cleanType === 'PAGO_PROVEEDOR' ||
        cleanType === 'PAGO A PROVEEDOR' ||
        cleanType === 'PROVEEDOR' ||
        cleanType === 'TRANSFERENCIA PROVEEDOR' ||
        exp.paymentMethod === 'Pago a Proveedor' ||
        exp.paymentMethod === 'Pago a proveedor';

      const isReimb =
        !isVendorPayment &&
        (cleanType === 'REINTEGRO' ||
         cleanType === 'REEMBOLSO' ||
         exp.paymentMethod === 'Reintegro' ||
         (exp.reimbursable && exp.paymentType !== 'PAGO_PROVEEDOR'));

      const formattedAmt = formatCurrency(exp.amount || 0, exp.currency);
      const bankInfo = exp.bankDetails?.alias
        ? `Alias: <strong>${escapeHtml(exp.bankDetails.alias)}</strong>`
        : exp.bankDetails?.cbuCvu
        ? `CBU/CVU: ${escapeHtml(exp.bankDetails.cbuCvu)}`
        : '';

      const typeLabel = isVendorPayment
        ? `<span style="color: #0284c7; font-weight: 600;">🏢 Pago a proveedor</span>`
        : isReimb
        ? `<span style="color: #d97706; font-weight: 600;">🔄 Reintegro</span>`
        : `<span style="color: #059669; font-weight: 600;">💳 ${escapeHtml(exp.paymentMethod || 'Pago Directo')}</span>`;

      return `
        <tr style="border-bottom: 1px solid #e2e8f0; ${idx % 2 === 0 ? 'background-color: #ffffff;' : 'background-color: #f8fafc;'}">
          <td style="padding: 10px 12px; font-size: 13px; font-weight: 600; color: #1e293b;">
            ${escapeHtml(exp.vendor || 'Sin especificar')}
            ${exp.invoiceNumber ? `<div style="font-size: 11px; color: #64748b; font-weight: normal;">N° ${escapeHtml(exp.invoiceNumber)}</div>` : ''}
          </td>
          <td style="padding: 10px 12px; font-size: 12px; color: #475569; white-space: nowrap;">
            ${formatDate(exp.date)}
          </td>
          <td style="padding: 10px 12px; font-size: 12px; color: #334155;">
            <span style="display: inline-block; padding: 2px 8px; background-color: #e0e7ff; color: #3730a3; border-radius: 4px; font-weight: 600; font-size: 11px;">
              ${escapeHtml(exp.project || 'General')}
            </span>
          </td>
          <td style="padding: 10px 12px; font-size: 12px; color: #475569;">
            ${escapeHtml(exp.category || 'Varios')}
          </td>
          <td style="padding: 10px 12px; font-size: 12px; color: #334155;">
            ${typeLabel}${bankInfo ? `<div style="font-size: 11px; color: #64748b; margin-top: 2px;">${bankInfo}</div>` : ''}
          </td>
          <td style="padding: 10px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right; white-space: nowrap;">
            ${formattedAmt}
          </td>
        </tr>
      `;
    })
    .join('');

  const bodyHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b; }
          .container { max-width: 680px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
          .header { background: #0f172a; padding: 24px 28px; color: #ffffff; }
          .badge { display: inline-block; background: rgba(52, 211, 153, 0.2); color: #34d399; font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 9999px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px; }
          .content { padding: 28px; }
          .summary-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px 20px; margin: 20px 0; display: flex; justify-content: space-between; }
          .table-container { overflow-x: auto; margin: 20px 0; border: 1px solid #e2e8f0; border-radius: 8px; }
          table { width: 100%; border-collapse: collapse; text-align: left; }
          th { background: #f1f5f9; padding: 10px 12px; font-size: 11px; font-weight: 700; color: #475569; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #cbd5e1; }
          .footer { background: #f8fafc; padding: 20px 28px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; text-align: center; }
          .btn { display: inline-block; background: #4f46e5; color: #ffffff !important; text-decoration: none; padding: 10px 20px; font-size: 13px; font-weight: 600; border-radius: 6px; margin-top: 15px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div class="badge">Gestión de Gastos</div>
            <h1 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">Ingeniería Sin Fronteras Argentina</h1>
            <p style="margin: 6px 0 0 0; font-size: 13px; color: #94a3b8;">Confirmación de Facturas/Tickets Registradas</p>
          </div>

          <div class="content">
            <p style="font-size: 15px; margin-top: 0;">Hola <strong>${escapeHtml(recipientName)}</strong>,</p>
            <p style="font-size: 14px; line-height: 1.5; color: #334155;">
              Te confirmamos que se ${count === 1 ? 'ha registrado exitosamente tu factura/ticket' : `han registrado exitosamente tus <strong>${count} facturas/tickets</strong>`} en el sistema de rendiciones de ISF Argentina.
            </p>

            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 18px; margin: 18px 0;">
              <table style="width: 100%; border: none;">
                <tr>
                  <td style="padding: 4px 0; font-size: 13px; color: #64748b;">Cantidad de Facturas/Tickets:</td>
                  <td style="padding: 4px 0; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${count}</td>
                </tr>
                <tr>
                  <td style="padding: 4px 0; font-size: 13px; color: #64748b;">Monto Total Rendido:</td>
                  <td style="padding: 4px 0; font-size: 16px; font-weight: 800; color: #059669; text-align: right;">${formattedTotal}</td>
                </tr>
                <tr>
                  <td style="padding: 4px 0; font-size: 13px; color: #64748b;">Fecha de Carga:</td>
                  <td style="padding: 4px 0; font-size: 13px; font-weight: 600; color: #334155; text-align: right;">
                    ${new Date().toLocaleDateString('es-AR')} ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}
                  </td>
                </tr>
              </table>
            </div>

            <div style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 8px;">Detalle de lo cargado:</div>
            <div class="table-container">
              <table>
                <thead>
                  <tr>
                    <th>Proveedor</th>
                    <th>Fecha Doc.</th>
                    <th>Centro de Costos</th>
                    <th>Categoría</th>
                    <th>Tipo</th>
                    <th style="text-align: right;">Monto</th>
                  </tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                </tbody>
              </table>
            </div>

            ${
              expenses.some(
                (e) =>
                  e.paymentType === 'REINTEGRO' ||
                  e.paymentMethod === 'Reintegro' ||
                  (e.reimbursable && e.paymentType !== 'PAGO_PROVEEDOR')
              )
                ? `<div style="background-color: #fef3c7; border: 1px solid #fde68a; border-radius: 6px; padding: 12px 14px; font-size: 12px; color: #92400e; margin-top: 15px;">
                    ℹ️ <strong>Atención Reintegros:</strong> Las facturas/tickets marcadas como reintegro fueron derivadas automáticamente a Tesorería / Administración para su correspondiente revisión y liquidación.
                  </div>`
                : ''
            }
            ${
              expenses.some(
                (e) =>
                  e.paymentType === 'PAGO_PROVEEDOR' ||
                  e.paymentMethod === 'Pago a Proveedor' ||
                  e.paymentMethod === 'Pago a proveedor'
              )
                ? `<div style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 12px 14px; font-size: 12px; color: #1e40af; margin-top: 15px;">
                    ℹ️ <strong>Atención Pagos a Proveedores:</strong> Las facturas/tickets marcadas como pago a proveedor fueron registradas en el circuito de pagos a proveedores de Administración y Finanzas.
                  </div>`
                : ''
            }

            <p style="font-size: 13px; color: #64748b; margin-top: 24px; line-height: 1.5;">
              Puedes acceder a la plataforma para consultar el estado de tus rendiciones y facturas/tickets en cualquier momento.
            </p>
          </div>

          <div class="footer">
            <strong>Ingeniería Sin Fronteras Argentina</strong> — Área de Administración, Finanzas y Tesorería<br>
            Este es un correo automático de notificación de carga de facturas/tickets.
          </div>
        </div>
      </body>
    </html>
  `;

  return sendGmailMessage({
    to: recipientEmail,
    cc: ccRecipients.length > 0 ? ccRecipients : undefined,
    subject,
    bodyHtml,
    fromName: 'ISF Finanzas',
    accessToken,
  });
}

/**
 * Sends a notification email to administrators whenever bank details are added or modified
 */
/** Emails de los administradores de la tabla de usuarios (opcionalmente sin incluir a alguien) */
async function getAdminEmails(excludeEmail?: string): Promise<string[]> {
  try {
    const admins = await getDocs(query(collection(db, 'app_users'), where('role', '==', 'admin')));
    const exclude = (excludeEmail || '').toLowerCase().trim();
    return Array.from(
      new Set(
        admins.docs
          .map((d) => String(d.data().email || '').toLowerCase().trim())
          .filter((e) => e && e !== exclude)
      )
    );
  } catch (err) {
    console.warn('[Admins] No se pudo leer la lista de administradores:', err);
    return [];
  }
}

function vendorChangesTableHtml(request: VendorChangeRequest): string {
  const rows = request.changedFields
    .map((field) => {
      const before = getVendorFieldValue(request.before, field) || '—';
      const after = getVendorFieldValue(request.proposed, field) || '—';
      const sensitive = SENSITIVE_VENDOR_FIELDS.includes(field);
      return `<tr>
        <td style="padding:8px 12px;font-size:12px;font-weight:600;color:#64748b;background:#f8fafc;border-bottom:1px solid #f1f5f9;">${escapeHtml(VENDOR_FIELD_LABELS[field] || field)}</td>
        <td style="padding:8px 12px;font-size:12px;color:#64748b;text-decoration:line-through;border-bottom:1px solid #f1f5f9;">${escapeHtml(before)}</td>
        <td style="padding:8px 12px;font-size:12px;font-weight:700;color:${sensitive ? '#b91c1c' : '#0f172a'};border-bottom:1px solid #f1f5f9;">${escapeHtml(after)}</td>
      </tr>`;
    })
    .join('');
  return `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;margin-top:12px;">
    <tr><th style="text-align:left;padding:8px 12px;font-size:11px;color:#475569;background:#f1f5f9;">Dato</th><th style="text-align:left;padding:8px 12px;font-size:11px;color:#475569;background:#f1f5f9;">Antes</th><th style="text-align:left;padding:8px 12px;font-size:11px;color:#475569;background:#f1f5f9;">Pedido</th></tr>
    ${rows}
  </table>`;
}

function simpleEmailHtml(title: string, badge: string, inner: string): string {
  const appUrl = typeof window !== 'undefined' ? window.location.origin : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#f1f5f9;margin:0;padding:20px;color:#1e293b;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
      <div style="background:#1e1b4b;padding:20px 24px;color:#ffffff;">
        <div style="display:inline-block;background:rgba(99,102,241,0.2);color:#a5b4fc;font-size:11px;font-weight:700;padding:3px 10px;border-radius:9999px;text-transform:uppercase;margin-bottom:8px;">${escapeHtml(badge)}</div>
        <h1 style="margin:0;font-size:18px;font-weight:700;color:#ffffff;">${escapeHtml(title)}</h1>
        <p style="margin:4px 0 0 0;font-size:12px;color:#cbd5e1;">Ingeniería Sin Fronteras Argentina</p>
      </div>
      <div style="padding:24px;font-size:14px;color:#334155;">${inner}
        ${appUrl ? `<p style="margin-top:20px;"><a href="${escapeHtml(appUrl)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;padding:10px 18px;border-radius:10px;">Abrir la aplicación</a></p>` : ''}
      </div>
      <div style="background:#f8fafc;padding:16px 24px;font-size:11px;color:#64748b;border-top:1px solid #e2e8f0;text-align:center;">Ingeniería Sin Fronteras Argentina · Sistema de Gastos</div>
    </div>
  </body></html>`;
}

/** Aviso a Administración: un Colaborador pidió cambiar la cuenta bancaria (CBU/alias) de un proveedor */
export async function notifyVendorChangeRequest(
  request: VendorChangeRequest
): Promise<{ success: boolean; error?: string }> {
  const recipients = await getAdminEmails(request.requestedByEmail);
  if (recipients.length === 0) return { success: false, error: 'No hay administradores a quienes avisar.' };
  const who = request.requestedByName ? `${request.requestedByName} (${request.requestedByEmail})` : request.requestedByEmail;
  const inner = `
    <p style="margin-top:0;"><strong>${escapeHtml(who)}</strong> pidió cambiar la <strong>cuenta bancaria</strong> del proveedor <strong>${escapeHtml(request.vendorName)}</strong>.</p>
    ${request.comment ? `<p style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:8px;padding:10px 14px;font-size:13px;color:#3730a3;">💬 ${escapeHtml(request.comment)}</p>` : ''}
    ${vendorChangesTableHtml(request)}
    <p style="font-size:13px;margin-top:16px;">El cambio <strong>no se aplicó</strong> al catálogo: revisalo en <strong>Proveedores → Pendientes de revisión</strong> para aprobarlo o rechazarlo. Antes de aprobar un CBU/alias nuevo, conviene confirmarlo con el proveedor.</p>`;
  return sendGmailMessage({
    to: recipients.join(', '),
    subject: `[ISF Finanzas] Pedido de cambio de cuenta bancaria: ${request.vendorName}`,
    bodyHtml: simpleEmailHtml('Pedido de cambio de cuenta bancaria', 'Pendiente de aprobación', inner),
    fromName: 'ISF Finanzas Alertas',
  });
}

/** Respuesta a quien pidió el cambio: aprobado o rechazado */
export async function sendVendorChangeResolutionEmail(params: {
  request: VendorChangeRequest;
  approved: boolean;
  note?: string;
  resolvedBy: { email: string; name?: string };
}): Promise<{ success: boolean; error?: string }> {
  const { request, approved, note, resolvedBy } = params;
  if (!request.requestedByEmail) return { success: false, error: 'Sin destinatario.' };
  const isNew = request.type === 'NEW_VENDOR';
  const what = isNew
    ? `El alta del proveedor <strong>${escapeHtml(request.vendorName)}</strong>`
    : `Tu pedido de cambio en el proveedor <strong>${escapeHtml(request.vendorName)}</strong>`;
  const inner = `
    <p style="margin-top:0;">${what} fue <strong style="color:${approved ? '#047857' : '#b91c1c'};">${approved ? 'aprobado' : 'rechazado'}</strong> por ${escapeHtml(resolvedBy.name || resolvedBy.email)}.</p>
    ${note ? `<p style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;font-size:13px;">💬 ${escapeHtml(note)}</p>` : ''}
    ${!isNew && request.changedFields.length > 0 ? vendorChangesTableHtml(request) : ''}
    ${approved ? '' : '<p style="font-size:13px;margin-top:16px;">Tus facturas/tickets no se modificaron. Si hace falta, consultá con Administración.</p>'}`;
  return sendGmailMessage({
    to: request.requestedByEmail,
    subject: `[ISF Finanzas] ${approved ? 'Aprobado' : 'Rechazado'}: ${isNew ? 'alta' : 'cambio'} del proveedor ${request.vendorName}`,
    bodyHtml: simpleEmailHtml(
      approved ? 'Cambio de proveedor aprobado' : 'Cambio de proveedor rechazado',
      isNew ? 'Alta de proveedor' : 'Pedido de cambio',
      inner
    ),
    fromName: 'ISF Finanzas',
  });
}

export async function notifyBankDetailsChange(params: {
  updatedBy: { email: string; name?: string };
  targetType: 'user' | 'vendor' | 'expense';
  targetName: string;
  bankDetails: UserBankDetails;
  accessToken?: string;
}): Promise<{ success: boolean; message?: string; error?: string }> {
  const { updatedBy, targetType, targetName, bankDetails, accessToken } = params;

  if (!bankDetails || (!bankDetails.bankName && !bankDetails.cbuCvu && !bankDetails.alias)) {
    return { success: false, error: 'Sin datos bancarios para notificar.' };
  }

  // Destinatarios: los administradores de la tabla de usuarios (sin emails fijos en el código)
  const recipients = await getAdminEmails(updatedBy.email);
  if (recipients.length === 0) {
    return { success: false, error: 'No hay administradores a quienes avisar.' };
  }
  const targetTypeLabel =
    targetType === 'user'
      ? 'Perfil de Colaborador'
      : targetType === 'vendor'
      ? 'Proveedor'
      : 'Rendición (Factura/Ticket)';

  const subject = `[ISF Finanzas] Notificación: Cambio/Alta de Datos Bancarios de ${targetName}`;

  const bodyHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
          .header { background: #1e1b4b; padding: 20px 24px; color: #ffffff; }
          .badge { display: inline-block; background: rgba(99, 102, 241, 0.2); color: #a5b4fc; font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 9999px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px; }
          .content { padding: 24px; }
          .data-table { width: 100%; border-collapse: collapse; margin-top: 16px; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
          .data-table td { padding: 10px 14px; font-size: 13px; border-bottom: 1px solid #f1f5f9; }
          .data-table td.label { font-weight: 600; color: #64748b; width: 35%; background: #f8fafc; }
          .data-table td.val { font-weight: 700; color: #0f172a; }
          .footer { background: #f8fafc; padding: 16px 24px; font-size: 11px; color: #64748b; border-top: 1px solid #e2e8f0; text-align: center; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div class="badge">Aviso de Seguridad y Finanzas</div>
            <h1 style="margin: 0; font-size: 18px; font-weight: 700; color: #ffffff;">Actualización de Datos Bancarios</h1>
            <p style="margin: 4px 0 0 0; font-size: 12px; color: #cbd5e1;">Ingeniería Sin Fronteras Argentina</p>
          </div>
          <div class="content">
            <p style="font-size: 14px; margin-top: 0; color: #334155;">
              Se ha registrado un alta o modificación de datos bancarios para <strong>${escapeHtml(targetName)}</strong> (${targetTypeLabel}).
            </p>
            <div style="background-color: #eef2ff; border: 1px solid #c7d2fe; border-radius: 8px; padding: 12px 16px; font-size: 12px; color: #3730a3; margin-bottom: 16px;">
              👤 <strong>Modificado por:</strong> ${escapeHtml(updatedBy.name || updatedBy.email)} (${escapeHtml(updatedBy.email)})<br>
              📅 <strong>Fecha y hora:</strong> ${new Date().toLocaleDateString('es-AR')} ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}
            </div>
            <div style="font-size: 13px; font-weight: 700; color: #0f172a;">Nuevos Datos Bancarios Registrados:</div>
            <table class="data-table">
              <tr><td class="label">Titular:</td><td class="val">${escapeHtml(bankDetails.accountHolder || '-')}</td></tr>
              <tr><td class="label">Banco:</td><td class="val">${escapeHtml(bankDetails.bankName || '-')}</td></tr>
              <tr><td class="label">Tipo de Cuenta:</td><td class="val">${escapeHtml(bankDetails.accountType || '-')}</td></tr>
              <tr><td class="label">CBU / CVU:</td><td class="val">${escapeHtml(bankDetails.cbuCvu || '-')}</td></tr>
              <tr><td class="label">Alias:</td><td class="val">${escapeHtml(bankDetails.alias || '-')}</td></tr>
              <tr><td class="label">CUIT / CUIL:</td><td class="val">${escapeHtml(bankDetails.cuitCuil || '-')}</td></tr>
            </table>
          </div>
          <div class="footer">
            Ingeniería Sin Fronteras Argentina · Sistema de Gastos<br>
            Notificación automática enviada a la Administración.
          </div>
        </div>
      </body>
    </html>
  `;

  return sendGmailMessage({
    to: recipients.join(', '),
    subject,
    bodyHtml,
    fromName: 'ISF Finanzas Alertas',
    accessToken,
  });
}

/**
 * Sends an automated notification email when an expense payment is reverted to PENDING
 */
export async function sendPaymentReversalEmail(params: {
  expense: Expense;
  costCenters?: CostCenter[];
  appUsers?: AppUserRecord[];
  currentUser?: UserProfile | null;
  accessToken?: string;
  reversalReason?: string;
}): Promise<{
  success: boolean;
  messageId?: string;
  message?: string;
  error?: string;
}> {
  const { expense, costCenters, appUsers, currentUser, accessToken, reversalReason } = params;

  const recipientEmail = expense.submittedByEmail || currentUser?.email || '';
  if (!recipientEmail) {
    return { success: false, error: 'La factura/ticket no tiene el email de quien la cargó.' };
  }

  const recipientName =
    expense.submittedByName ||
    recipientEmail.split('@')[0] ||
    'Colaborador';

  const ccRecipients = resolveEmailCcRecipients({
    toEmail: recipientEmail,
    expense,
    costCenters,
    appUsers,
  });

  const matchedCenter = costCenters?.find(
    (c) => c.name.toLowerCase() === (expense.project || '').toLowerCase()
  );
  const centerLabel = matchedCenter
    ? `${escapeHtml(matchedCenter.code)} - ${escapeHtml(matchedCenter.name)}`
    : escapeHtml(expense.project || 'General');

  const formattedAmount = formatCurrency(expense.amount || 0, expense.currency);
  const subject = `[ISF Finanzas] Reversión de Pago: ${expense.vendor || 'Factura/ticket'} (${formattedAmount})`;

  const dateFormatted = formatDate(expense.date);
  const revertedByName = currentUser?.name || currentUser?.email || 'Administración';
  const timestampStr = `${new Date().toLocaleDateString('es-AR')} ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}`;

  const bodyHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
          .header { background: #0f172a; padding: 22px 24px; color: #ffffff; border-bottom: 3px solid #f59e0b; }
          .badge { display: inline-block; background: rgba(245, 158, 11, 0.2); color: #fde68a; font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 9999px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px; }
          .content { padding: 24px; }
          .data-table { width: 100%; border-collapse: collapse; margin-top: 16px; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
          .data-table td { padding: 9px 12px; font-size: 12.5px; border-bottom: 1px solid #f1f5f9; }
          .data-table td.label { font-weight: 600; color: #64748b; width: 35%; background: #f8fafc; }
          .data-table td.val { font-weight: 700; color: #0f172a; }
          .footer { background: #f8fafc; padding: 16px 24px; font-size: 11px; color: #64748b; border-top: 1px solid #e2e8f0; text-align: center; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div class="badge">Aviso de Reversión</div>
            <h1 style="margin: 0; font-size: 18px; font-weight: 700; color: #ffffff;">Reversión de Pago Registrado</h1>
            <p style="margin: 4px 0 0 0; font-size: 12px; color: #cbd5e1;">Ingeniería Sin Fronteras Argentina · Administración y Finanzas</p>
          </div>
          <div class="content">
            <p style="font-size: 14px; margin-top: 0; color: #334155;">
              Hola <strong>${escapeHtml(recipientName)}</strong>,
            </p>
            <p style="font-size: 13.5px; color: #334155; line-height: 1.5;">
              Te informamos que se ha <strong>revertido el registro de pago</strong> correspondiente a la factura/ticket de <strong>${escapeHtml(expense.vendor || 'Proveedor')}</strong> por <strong>${formattedAmount}</strong>.
            </p>
            <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 12px 16px; font-size: 12.5px; color: #92400e; margin: 16px 0;">
              ⚠️ <strong>Estado actual:</strong> La factura/ticket ha regresado al estado <strong>Pendiente de Pago</strong> en la plataforma para su debida revisión, ajuste o posterior liquidación.
              ${reversalReason ? `<div style="margin-top: 6px; font-size: 12px;"><strong>Motivo indicado:</strong> ${escapeHtml(reversalReason)}</div>` : ''}
            </div>

            <div style="font-size: 13px; font-weight: 700; color: #0f172a; margin-top: 14px;">Detalles de la factura/ticket (pago revertido):</div>
            <table class="data-table">
              <tr><td class="label">Proveedor:</td><td class="val">${escapeHtml(expense.vendor || '-')}</td></tr>
              ${expense.invoiceNumber ? `<tr><td class="label">N° Factura/Ticket:</td><td class="val">${escapeHtml(expense.invoiceNumber)}</td></tr>` : ''}
              <tr><td class="label">Fecha Factura/Ticket:</td><td class="val">${dateFormatted}</td></tr>
              <tr><td class="label">Centro de Costos:</td><td class="val">${centerLabel}</td></tr>
              <tr><td class="label">Categoría:</td><td class="val">${escapeHtml(expense.category || '-')}</td></tr>
              <tr><td class="label">Monto:</td><td class="val" style="color: #0f172a; font-size: 13.5px;">${formattedAmount}</td></tr>
              <tr><td class="label">Tipo / Método:</td><td class="val">${escapeHtml(expense.paymentMethod || 'Pago a Proveedor')}</td></tr>
              <tr><td class="label">Revertido por:</td><td class="val">${escapeHtml(revertedByName)}</td></tr>
              <tr><td class="label">Fecha de Reversión:</td><td class="val">${timestampStr}</td></tr>
            </table>

            <p style="font-size: 12px; color: #64748b; margin-top: 20px; line-height: 1.5;">
              ℹ️ Los comprobantes de pago y certificados de retención que se hubieran subido previamente para este pago han sido eliminados de Google Drive y del sistema.
            </p>
          </div>
          <div class="footer">
            <strong>Ingeniería Sin Fronteras Argentina</strong> — Área de Administración, Finanzas y Tesorería<br>
            Este es un correo automático generado por el sistema de gestión de gastos.
          </div>
        </div>
      </body>
    </html>
  `;

  return sendGmailMessage({
    to: recipientEmail,
    cc: ccRecipients.length > 0 ? ccRecipients : undefined,
    subject,
    bodyHtml,
    fromName: 'ISF Finanzas',
    accessToken,
  });
}


/**
 * Fetches Google Drive Folder Name and details automatically from URL or ID
 */
export async function fetchDriveFolderInfo(
  folderUrlOrId: string,
  accessToken?: string
): Promise<{
  success: boolean;
  folderId?: string;
  folderName?: string | null;
  webViewLink?: string;
  error?: string;
  /** Motivo exacto si no se pudo leer el nombre (respuesta de Drive o falta de credenciales) */
  reason?: string;
}> {
  if (!folderUrlOrId || !folderUrlOrId.trim()) {
    return { success: false, error: 'URL o ID de carpeta vacío' };
  }

  const token = accessToken || getStoredWorkspaceToken();

  try {
    const res = await authFetch('/api/drive-folder-info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderUrl: folderUrlOrId.trim(),
        accessToken: token,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      return data;
    }
  } catch (err: any) {
    console.warn('Error fetching drive folder info:', err);
  }

  return { success: false, error: 'No se pudo obtener información de la carpeta' };
}

export interface DriveDiagnostics {
  configured: boolean;
  error?: string;
  /** Cuenta institucional con la que el servidor usa Drive */
  account?: string | null;
  scopes?: string[];
  canReadAnyFolder?: boolean;
  /** El token solo permite tocar los archivos que crea la app (drive.file) */
  onlyAppFiles?: boolean;
}

/** Con qué cuenta y permisos usa Drive el servidor (solo Administración) */
export async function fetchDriveDiagnostics(): Promise<DriveDiagnostics | null> {
  try {
    const res = await authFetch('/api/drive/diagnostics');
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null;
    return (await res.json()) as DriveDiagnostics;
  } catch {
    return null;
  }
}

/**
 * Sends an automated welcome email to a new user registered in the system
 */
export async function sendNewUserWelcomeEmail(params: {
  user: { email: string; name?: string; role?: 'admin' | 'user' };
  appUsers?: AppUserRecord[];
  explicitCc?: string | string[];
  accessToken?: string;
}): Promise<{ success: boolean; message?: string; error?: string }> {
  const { user, appUsers, explicitCc, accessToken } = params;

  if (!user.email || !user.email.includes('@')) {
    return { success: false, error: 'Email inválido para enviar bienvenida.' };
  }

  const recipientName = user.name || user.email.split('@')[0];
  const roleLabel = user.role === 'admin' ? 'Administrador / Tesorería' : 'Colaborador / Rendidor de Gastos';
  const appUrl = 'https://facturas-isf.ai.studio/';

  const ccRecipients = resolveEmailCcRecipients({
    toEmail: user.email,
    appUsers,
    explicitCc,
  });

  const subject = 'Bienvenido/a al Sistema de Rendición de Gastos — Ingeniería Sin Fronteras Argentina';

  const bodyHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 20px; color: #1e293b; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 14px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 10px rgba(0, 0, 0, 0.05); }
          .header { background: #0f172a; padding: 28px 24px; color: #ffffff; text-align: center; }
          .badge { display: inline-block; background: rgba(99, 102, 241, 0.25); color: #c7d2fe; font-size: 11px; font-weight: 700; padding: 4px 12px; border-radius: 9999px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 10px; }
          .content { padding: 28px 24px; font-size: 14px; line-height: 1.6; color: #334155; }
          .feature-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 18px 0; }
          .feature-item { display: flex; margin-bottom: 12px; }
          .feature-icon { font-size: 16px; margin-right: 10px; flex-shrink: 0; }
          .btn-container { text-align: center; margin: 28px 0 16px 0; }
          .btn { display: inline-block; background-color: #4f46e5; color: #ffffff !important; font-weight: 700; font-size: 14px; padding: 12px 28px; border-radius: 10px; text-decoration: none; box-shadow: 0 2px 4px rgba(79, 70, 229, 0.3); }
          .footer { background: #f8fafc; padding: 18px 24px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; text-align: center; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div class="badge">Ingeniería Sin Fronteras Argentina</div>
            <h1 style="margin: 0; font-size: 20px; font-weight: 800; color: #ffffff;">Sistema de Rendición de Gastos</h1>
            <p style="margin: 6px 0 0 0; font-size: 13px; color: #cbd5e1;">Área de Administración, Finanzas y Tesorería</p>
          </div>

          <div class="content">
            <p style="margin-top: 0; font-size: 15px;">Hola <strong>${escapeHtml(recipientName)}</strong>,</p>
            
            <p>
              Te damos la bienvenida al sistema digital de facturas/tickets y rendición de gastos de <strong>Ingeniería Sin Fronteras Argentina</strong>. Tu cuenta ha sido habilitada con el perfil de <strong>${roleLabel}</strong>.
            </p>

            <div class="feature-box">
              <div style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 10px;">¿Cómo funciona el sistema?</div>
              
              <div class="feature-item">
                <span class="feature-icon">📄</span>
                <div>
                  <strong>Carga inteligente de facturas/tickets:</strong> Puedes arrastrar o fotografiar tus facturas y tickets (imágenes o PDF). El lector con inteligencia artificial extraerá de forma automática el proveedor, CUIT, fecha y monto.
                </div>
              </div>

              <div class="feature-item">
                <span class="feature-icon">📁</span>
                <div>
                  <strong>Centro de Costos & Google Drive:</strong> Asigna cada factura/ticket a su proyecto correspondiente. Los archivos se ordenan y guardan automáticamente en las carpetas de Google Drive de ISF con la nomenclatura estandarizada.
                </div>
              </div>

              <div class="feature-item">
                <span class="feature-icon">💳</span>
                <div>
                  <strong>Reintegros y Pagos:</strong> Si abonaste con fondos personales, indica "Reintegro" y tus datos bancarios (Alias / CBU) para que Tesorería gestione el reintegro.
                </div>
              </div>

              <div class="feature-item" style="margin-bottom: 0;">
                <span class="feature-icon">📊</span>
                <div>
                  <strong>Seguimiento en vivo:</strong> Consulta en todo momento el estado de tus facturas/tickets, fechas de pago y notas contables.
                </div>
              </div>
            </div>

            <div class="btn-container">
              <a href="${appUrl}" target="_blank" class="btn">
                Ingresar al Sistema de Rendición
              </a>
            </div>

            <p style="font-size: 12px; color: #64748b; text-align: center; margin-top: 10px;">
              Enlace directo: <a href="${appUrl}" style="color: #4f46e5;">${appUrl}</a>
            </p>
          </div>

          <div class="footer">
            <strong>Ingeniería Sin Fronteras Argentina</strong><br>
            Por cualquier consulta o duda operativa, contáctate con el equipo de Administración y Finanzas.
          </div>
        </div>
      </body>
    </html>
  `;

  return sendGmailMessage({
    to: user.email,
    cc: ccRecipients.length > 0 ? ccRecipients : undefined,
    subject,
    bodyHtml,
    fromName: 'ISF Finanzas',
    accessToken,
  });
}


