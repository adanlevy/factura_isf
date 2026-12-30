# Manual de Funcionamiento — Factura ISF

**Sistema de Rendición de Gastos y Gestión de Pagos**
Ingeniería Sin Fronteras Argentina (CUIT 30‑71254928‑5)

> Versión de la aplicación al momento de este manual: **v2.5.9** (compilación 2026.09.11).
> Este documento describe el funcionamiento de la aplicación tal como está implementada en el código de este repositorio.

---

## Índice

1. [¿Qué es Factura ISF?](#1-qué-es-factura-isf)
2. [Conceptos clave (glosario rápido)](#2-conceptos-clave-glosario-rápido)
3. [Roles y perfiles de acceso](#3-roles-y-perfiles-de-acceso)
4. [Ingreso al sistema (login)](#4-ingreso-al-sistema-login)
5. [Mi perfil y cuenta para reintegros](#5-mi-perfil-y-cuenta-para-reintegros)
6. [Guía para el Colaborador / Rendidor](#6-guía-para-el-colaborador--rendidor)
   - 6.1 [Cargar facturas/tickets con IA](#61-cargar-facturastickets-con-ia)
   - 6.2 [Los tipos de pago](#62-los-tipos-de-pago)
   - 6.3 [Centro de costos y categoría](#63-centro-de-costos-y-categoría)
   - 6.4 [Mis Gastos: ver, buscar, editar](#64-mis-gastos-ver-buscar-editar-y-eliminar)
   - 6.5 [Ver y reemplazar una factura/ticket](#65-ver-y-reemplazar-una-facturaticket)
   - 6.6 [Correos automáticos que vas a recibir](#66-correos-automáticos-que-vas-a-recibir)
7. [Guía para Administración y Finanzas](#7-guía-para-administración-y-finanzas)
   - 7.1 [Gestión de Pagos](#71-gestión-de-pagos)
   - 7.2 [Pedir datos bancarios](#72-pedir-datos-bancarios)
   - 7.3 [Pagar un reintegro o proveedor (individual)](#73-pagar-un-reintegro-o-proveedor-individual)
   - 7.4 [Pago en lote](#74-pago-en-lote)
   - 7.5 [Retenciones: certificado](#75-retenciones-certificado-de-retenciones)
   - 7.6 [Revertir un pago](#76-revertir-un-pago)
   - 7.7 [Exportar y respaldos](#77-exportar-csv)
   - 7.8 [Proveedores](#78-proveedores)
   - 7.9 [Centros de Costos](#79-centros-de-costos)
   - 7.10 [Usuarios y Roles](#710-usuarios--roles)
   - 7.11 [Sistema y Métricas](#711-sistema-y-métricas)
   - 7.12 [Log de Cambios y Auditoría](#712-log-de-cambios-y-auditoría)
8. [Cómo funciona por detrás (arquitectura)](#8-cómo-funciona-por-detrás-arquitectura)
9. [Seguridad y privacidad](#9-seguridad-y-privacidad)
10. [Preguntas frecuentes y resolución de problemas](#10-preguntas-frecuentes-y-resolución-de-problemas)
11. [Anexos](#11-anexos)

---

## 1. ¿Qué es Factura ISF?

**Factura ISF** es una aplicación web para digitalizar la rendición de gastos de Ingeniería Sin Fronteras Argentina. Resuelve dos necesidades:

- **Para el equipo de terreno / colaboradores:** subir facturas/tickets (también recibos) sacándoles una foto o adjuntando el archivo. La aplicación **lee la factura/ticket con Inteligencia Artificial** y completa los datos automáticamente (proveedor, monto, fecha, CUIT, N° de factura).
- **Para el equipo administrativo / de finanzas:** administrar todas esas facturas/tickets y **pagar reintegros, pagar a proveedores, o dejar asentados pagos con tarjeta corporativa o de débito**, con avisos por correo, archivo automático en Google Drive y trazabilidad completa.

Todos los datos se guardan en **la nube (Firebase Firestore) de forma centralizada y compartida**: lo que carga una persona lo ven todas en tiempo real, en cualquier dispositivo. Las imágenes y archivos se archivan automáticamente en **Google Drive**, ordenados por centro de costos.

La aplicación funciona en el navegador (computadora o celular). En el celular aparece un botón flotante **➕** para cargar un gasto rápido.

---

## 2. Conceptos clave (glosario rápido)

En la app se usan dos términos distintos que conviene no confundir:
- **Factura/ticket:** el documento del gasto que se carga en la app.
- **Comprobante de pago:** la constancia de la transferencia que hace Administración al pagar.

| Concepto | Qué significa |
|---|---|
| **Gasto (factura/ticket)** | Cada factura, ticket o recibo cargado, con sus datos. Es la unidad básica del sistema. |
| **Comprobante de pago** | La constancia de la transferencia que adjunta Administración al pagar un gasto. |
| **Centro de Costos** | El proyecto o rubro al que se imputa el gasto (ej. *Gastos Proyectos de Agua*, *SEAP*, *Gastos de Administración*). Cada uno tiene una **sigla** (ej. `GPA`, `SEAP`, `GADM`) y una **carpeta propia en Google Drive**. Es **obligatorio** asignarlo. |
| **Categoría** | El tipo de gasto (ej. *Transporte*, *Alimentos y Viáticos*, *Honorarios*). |
| **Tipo de Pago** | Cómo se pagó o se va a pagar el gasto. Hay 4 (ver §6.2). Define si corresponde reintegro. |
| **Reintegro** | Devolución de dinero a un colaborador que pagó de su bolsillo. |
| **Estado** | Situación de la factura/ticket: *Pendiente*, *Pagado*, *Pagado - Pend. Retención* o *Directo*. |
| **Proveedor** | Empresa o persona a la que se le paga. Existe un **catálogo de proveedores** con sus datos bancarios. |
| **Datos de cuenta** | CBU/CVU, Alias, Banco, CUIT y titular necesarios para transferir. |
| **Retenciones** | Retenciones impositivas (AFIP/ARCA) que a veces deben practicarse al pagar; requieren un **certificado**. |

---

## 3. Roles y perfiles de acceso

Existen **dos perfiles**. El perfil se determina automáticamente según el correo con el que ingresás.

### 👤 Colaborador / Rendidor (`user`)
Es el equipo de ingeniería y terreno. Puede:
- Cargar facturas/tickets.
- Ver, buscar y editar **sus propias** facturas/tickets en *Mis Gastos* (mientras no estén pagadas).
- Ver y editar su perfil y datos bancarios.

Solo ve la pestaña **Mis Gastos**.

### 🛡️ Administrador / Finanzas (`admin`)
Es el equipo administrativo, financiero y de tesorería. Tiene **acceso total**: todo lo del colaborador **más** las pestañas:
- **Gestión Pagos** — liquidar reintegros y pagos.
- **Proveedores** — catálogo de proveedores y cuentas.
- **Centro de Costos** — gestión de siglas y carpetas de Drive.
- **Usuarios / Roles** — habilitar personas y asignar roles.
- **Sistema** — métricas de uso y costos.
- **Log de Cambios** — auditoría de todo lo que se modifica.

### Cambio de vista
Un usuario administrador puede alternar entre "vista Administrador" y "vista Colaborador" desde su **perfil** (botones **Admin** / **Colaborador**), útil para ver la aplicación como la ve un rendidor. La vista elegida se mantiene hasta que la cambies (no cambia tus permisos reales). Un colaborador **no** puede pasarse a Administrador: el rol lo asigna un administrador desde *Usuarios / Roles*.

---

## 4. Ingreso al sistema (login)

1. Abrí la aplicación. Aparece la pantalla **"Factura ISF — Ingeniería Sin Fronteras Argentina · Sistema de Gastos"**.
2. Hacé clic en **"Ingresar con cuenta de Google"**.
3. Elegí tu cuenta de Google institucional o habilitada.

**Importante sobre quién puede entrar:**
- Solo pueden ingresar los correos **previamente habilitados** por un administrador (desde *Usuarios / Roles*), más un conjunto de administradores predefinidos de la organización.
- Si tu correo no está habilitado, verás: *"Acceso denegado: El correo … no está habilitado como colaborador o administrador. Por favor, solicita a un administrador que te agregue en el panel de gestión de usuarios."*
- La aplicación **solo pide permisos mínimos de Google** (tu identidad, nombre, email y foto). **No** pide acceso a tu Drive ni a tu Gmail personales.

> **Nota técnica (error 400 / origin_mismatch):** si aparece un error de origen al iniciar sesión, la pantalla ofrece una sección **"Verificar Client ID y Origen OAuth"** para copiar el origen que debe registrarse en Google Cloud Console. Es una tarea de configuración para el administrador técnico, no un paso normal del usuario.

---

## 5. Mi perfil y cuenta para reintegros

Hacé clic en tu **nombre/avatar** (arriba a la derecha) para abrir tu perfil.

- **Identidad de Google (solo lectura):** *Nombre y Apellido* y *Correo Electrónico* vienen de Google y no se editan manualmente.
- **Mi cuenta para reintegros:** el perfil **no guarda datos bancarios sueltos**. Se asocia un **registro del listado de proveedores** (tu nombre con tu CBU/alias), que es la cuenta a la que se transfieren tus «Reintegro a mí».
  - **Elegir / Cambiar:** abre un buscador del listado de proveedores (por nombre, CUIT, alias o CBU). Si tu registro no existe, lo creás ahí mismo. Antes de asociarlo se pide confirmación (*"¿Estás seguro de que esta es tu cuenta?"*).
  - **Primera vez:** si todavía no elegiste tu cuenta, la primera vez que cargues una factura/ticket como **«Reintegro a mí»** se abre ese buscador; al confirmar, queda asociada a tu perfil para las próximas. Si cancelás, la factura/ticket vuelve al tipo de pago anterior.
  - **¿Cambió tu CBU o alias?** Elegí otro registro, o editá la cuenta al cargar una factura/ticket: el cambio le llega a Administración como **pedido de cambio** para aprobar (ver Proveedores).
  - Si tenías datos bancarios cargados en el perfil con la versión anterior, el buscador te sugiere el registro que coincide (o los usa para crear el tuyo) y, al asociarlo, esos datos sueltos se borran.

Desde este panel también podés **cerrar sesión / cambiar de cuenta** ("Desconectar cuenta").

---

## 6. Guía para el Colaborador / Rendidor

### 6.1 Cargar facturas/tickets con IA

Para cargar un gasto, tocá **"Cargar Factura/Ticket"** (o el botón flotante **➕** en el celular). Se abre la ventana **"Carga de Facturas/Tickets — Extracción con IA"**.

**Formas de cargar:**
- Al abrirse, **se abre solo el explorador de archivos** para que elijas rápido.
- Botón **"Cargar"** o **"Seleccionar archivos"**: acepta **imágenes (JPG, PNG) y PDF**, y **podés seleccionar varios a la vez**.
- **Arrastrar y soltar** los archivos sobre la ventana.

> En el celular, al elegir archivo el sistema operativo suele ofrecer la cámara como una opción más del diálogo. La aplicación no tiene un botón de cámara ni de grabación de voz propios.

**Qué hace la IA automáticamente:** cada archivo aparece como una fila con una miniatura y el cartel **"Analizando IA…"**. La Inteligencia Artificial (**Google Gemini** por defecto, o **Claude** si Administración lo eligió en Sistema) **lee la factura/ticket** y completa:
- **Proveedor / comercio**
- **Monto** (la app opera solo en **pesos argentinos, ARS**)
- **Fecha**
- **CUIT** del emisor
- **N° de factura / ticket**
- **Ítems** (detalle de renglones, si figuran)
- Verifica si la factura/ticket está **emitida a nombre de ISF** (CUIT 30‑71254928‑5).

**Si la factura/ticket no está a nombre de ISF**, aparece un aviso: *"Atención: Titular de la Factura/Ticket — La factura no parece estar a nombre de Ingeniería Sin Fronteras"*, mostrando a quién figura, y podés **Cancelar carga** o **Aceptar** y continuar igual.

**Qué tenés que completar o revisar vos:**
- Verificar/corregir **Monto** y **Fecha** (son obligatorios; si la IA no los detecta con certeza, la fila queda marcada como *"Falta Monto o Fecha"* y hay que completarlos a mano).
- Elegir el **Centro de Costos** (obligatorio).
- Si la **fecha de la factura/ticket** es de hace más de 6 meses o está en el futuro, la app pide confirmarla (suele ser un año mal leído por la IA).
- Elegir el **Tipo de pago** (ver §6.2). **Es obligatorio**: sin tipo de pago no se puede guardar.
- Completar **datos de cuenta** si corresponde (reintegro o pago a proveedor).
- Notas contables si querés.

**Guardar:** botón verde de guardar en cada fila, o **"Guardar todos los listos (N)"** cuando hay varios listos. Al guardar, la factura/ticket:
- Se registra en la nube y **se sube automáticamente a Google Drive**, a la carpeta del centro de costos.
- Se dispara un **correo de confirmación** al que lo cargó, con el resumen.

Cuando se guarda la última factura/ticket de la cola, **la ventana de carga se cierra sola** y aparece el aviso de que quedó registrada. Si quedan facturas/tickets incompletas sin guardar, la ventana sigue abierta para completarlos.

### 6.2 Los tipos de pago

El tipo de pago define **cómo se pagó** y **si corresponde reintegro**. Es de selección **mutuamente excluyente** (uno solo):

| Tipo | Cuándo usarlo | ¿Requiere datos bancarios? | Estado inicial |
|---|---|---|---|
| **🔄 Reintegro a mí** | Pagaste con **fondos propios** y pedís que te lo devuelvan. | **Sí** — tu cuenta para reintegros (el registro de proveedor asociado a tu perfil). | Pendiente de reintegro |
| **👥 Reintegro a otra persona** | Pagó **otra persona** con fondos propios (por ejemplo, un voluntario) y vos cargás la factura/ticket. | **Sí** — la cuenta de esa persona: se elige del catálogo o se carga con **"Nueva cuenta"**. **No** se completa con la tuya. | Pendiente de reintegro |
| **🏢 Pago a Proveedor** | Se le va a **transferir directamente al proveedor**. | **Sí** — datos de la cuenta del proveedor (se eligen del catálogo). | Pendiente de pago |
| **💳 Tarjeta Corporativa** | Se **abonó con la tarjeta corporativa** de la organización. | No | Directo (no requiere reintegro) |
| **🏦 Tarjeta Débito Galicia** | Se **debitó de la cuenta institucional del Banco Galicia**. | No | Directo (no requiere reintegro) |

- En **Reintegro a mí**, la cuenta es el registro de proveedor asociado a tu perfil (al editar, botón **"Usar mi cuenta"**). Si todavía no tenés uno asociado, la app te pide elegirlo la primera vez. Un reintegro no se puede guardar sin una cuenta a la que transferir.
- En **Reintegro a otra persona**, no se ofrece tu cuenta: hay que elegir o cargar la de la persona (CBU/CVU o alias), si no, no deja guardar. Los avisos de pago te llegan a vos, que cargaste la factura/ticket.
- En **Pago a Proveedor**, elegís el proveedor del **catálogo oficial** y sus datos (CBU, alias, CUIT, titular) se completan solos y quedan en modo lectura.
- La IA **no** decide el tipo de pago: lo elegís vos, y es obligatorio. **Reintegro** y **Pago a Proveedor** quedan *Pendientes* de pago; las tarjetas quedan como *Directo*.
- Un gasto cargado como **tarjeta** no se puede convertir después en Reintegro o Pago a Proveedor desde la edición del colaborador: lo corrige Administración.

### 6.3 Centro de costos y categoría

- **Centro de Costos (obligatorio):** la aplicación **sugiere** uno automáticamente según tu historial de uso, y el desplegable está agrupado en **"⭐ Frecuentes"** y **"📁 Todos los Centros (A‑Z)"**. Podés cambiarlo. Cada centro de costos tiene una sigla y una carpeta de Drive asociadas. Si después lo corregís desde la edición, el archivo en Drive se mueve solo a la carpeta del nuevo centro y se renombra con la nueva sigla (§8.2).
- **Categoría:** en la carga masiva de facturas/tickets la categoría se guarda como *General*. La **categoría específica** (ej. *Transporte, Combustible y Peajes*) se puede asignar/ajustar desde la **edición de la factura/ticket** (§6.4), donde también está disponible para el equipo administrativo.

### 6.4 Mis Gastos: ver, buscar, editar y eliminar

La pestaña **"Mis Gastos"** muestra **todas tus facturas/tickets** (las cargadas con tu email), sin importar cuántas haya cargado el resto de la organización. Arriba ves tu total: *"Facturas/tickets de {vos}: {cantidad} • Monto acumulado: {total}"*.

- **Buscar:** caja de búsqueda por proveedor, centro de costos, CUIT, notas, N° de factura, monto, alias/CBU, etc.
- **Ordenar:** hacé clic en el encabezado de cualquier columna (Fecha Carga, Fecha Doc., Nombre/Factura, Centro de Costos, Monto, Estado…).
- **Columnas:** Fecha de carga, Fecha del documento, Nombre/Factura, Centro de Costos (con el ícono de Drive, que abre el archivo de la factura/ticket, y el estado de subida), Monto, **Estado**, Datos de Cuenta, Notas Contables y Acciones.
- **Estados posibles:** **Pendiente** (ámbar), **Pagado** (verde), **Pagado - Pend. Retención** (naranja) o **Directo** (gris, pagos institucionales que no requieren reintegro).
- **Acciones por fila:**
  - 👁 **Ver / abrir documentos** — abre el visor (factura/ticket, comprobante de pago y certificado, si los hay).
  - ✏️ **Editar** — abre la edición. **Si la factura/ticket ya está pagada, aparece un candado 🔒 y no se puede editar** (queda bloqueada).
  - 🗑 **Eliminar** — pide confirmación (lo borra tanto de *Mis Gastos* como de *Gestión de Pagos*).

### 6.5 Ver y reemplazar una factura/ticket

El **visor de documentos** muestra la imagen o PDF y todos los datos: Monto, Centro de Costos, Solicitante, Categoría, Forma de Pago, Estado, datos de transferencia (con botón **Copiar**), notas e ítems de la factura.

Tiene **pestañas** según lo que exista: *Factura/Ticket Original*, *Comprobante de Pago* y *Certificado de Retención*.

Desde el visor podés **Descargar**, **Ver en Drive** y **Reemplazar** la foto/archivo. **Reemplazar** cambia el archivo (por ejemplo, una foto borrosa por una nítida) **sin alterar los datos contables**, y actualiza también la copia en Google Drive. Una vez **pagado**, el archivo queda como evidencia contable: **solo Administración** puede reemplazarlo.

Los enlaces a Drive de una factura/ticket solo se abren si son enlaces de Google (`https://…google.com`); cualquier otro enlace se ignora por seguridad.

### 6.6 Correos automáticos que vas a recibir

El sistema te envía correos automáticamente (a la cuenta con la que cargaste la factura/ticket):
- **Confirmación de carga** de tu factura/ticket o de un lote (resumen con tabla y total).
- **Solicitud de datos bancarios**, si Administración necesita tu CBU/Alias para reintegrarte.
- **Confirmación de pago / reintegro liquidado**, cuando te pagan.
- **Reversión**, si un pago se revirtió a pendiente.
- **Bienvenida**, cuando un administrador te da de alta por primera vez.

---

## 7. Guía para Administración y Finanzas

*(Requiere perfil Administrador / Finanzas.)*

### 7.1 Gestión de Pagos

La pestaña **"Gestión Pagos"** es el panel central del equipo contable. Es una tabla (o tarjetas en el celular) con todas las facturas/tickets.

- **Buscar:** *"Buscar por proveedor, solicitante, alias, CBU…"* (busca en prácticamente todos los campos, incluidos los bancarios).
- **Filtrar por estado:** Todos, **Pendientes de Reintegro / Pago**, **Pagado - Pendiente Retención**, **Pendientes Sin Datos Bancarios**, **Ya Reintegrados / Pagados**, **Pago Institucional Directo**.
- **Filtrar por centro de costos** (con un grupo de "Más Utilizados").
- **Columnas:** Fecha Carga, Fecha Doc., Enviado por, Nombre/Factura, Centro de Costos (con el ícono de Drive, que abre el archivo de la factura/ticket —gris si todavía no está en Drive—, y el estado de subida), Monto, **Estado**, Datos de Cuenta, Notas Contables y Acciones.

**Los botones de estado dicen qué hacer:**
- **"Pagar"** (verde) — factura/ticket pendiente: abre el proceso de pago.
- **"Pagado"** (verde) — ya liquidado; al pasar el mouse ofrece **"Revertir"**.
- **"Pagado - Pend. Retención"** (naranja) — pagado pero falta subir el certificado de retención; al hacer clic se abre la carga del certificado.
- **"Directo"** (gris) — pago institucional que no requiere acción.

**Selección múltiple:** al tildar varias filas aparece una barra con el **total seleccionado** y botones **"Pagar"** (pago en lote), **"Eliminar"** y **"Limpiar"**. Siempre está disponible **"Exportar CSV"**.

### 7.2 Pedir datos bancarios

Cuando un reintegro está pendiente y **no tiene CBU/Alias**, en la columna *Datos de Cuenta* aparece **"Pedir Datos"** (o **"Re‑pedir"** si ya se pidió). Abre un correo prearmado que solicita al colaborador su **CBU/CVU, Alias, Banco y CUIT/CUIL**. Podés:
- Editar destinatario, asunto y mensaje.
- **"Abrir en Gmail (1 Clic)"**, usar **"Otro Correo"** (mailto) o **"Copiar"** el texto.
- **"Registrar & Despachar"** para enviarlo por la API de Gmail y dejar registrada la fecha del pedido.

### 7.3 Pagar un reintegro o proveedor (individual)

Con **"Pagar"** se abre **"Pagar Factura/Ticket y Liquidar Reintegro"**:

1. **Resumen** de la factura/ticket (proveedor, monto, centro de costos, solicitante).
2. **Datos bancarios** del destinatario (o aviso de que no hay, para pagos en efectivo/otro canal).
3. **Cargar comprobante de pago (opcional):** adjuntá la constancia de la transferencia (PNG, JPG, PDF **o pegá una captura con Ctrl+V**). Se puede previsualizar, reemplazar o quitar.
4. **"Aplica Retenciones"** (opcional): si lo tildás, la factura/ticket quedará como **"Pagado - Pend. Retención"** (naranja) hasta que subas el certificado.
5. **"Confirmar Pago"**. Al confirmar, el sistema:
   - Sube el comprobante de pago a la **carpeta de Comprobantes de Pago y Retenciones** (ver §7.9). Si esa carpeta no está configurada, lo sube a la carpeta del centro de costos.
   - Marca la factura/ticket como **Pagada / Reintegrada** con su fecha.
   - Recién entonces **envía un correo de confirmación** al solicitante (con copia automática — ver §8.3), con los datos de la transferencia y la constancia adjunta. Si el pago no se pudo registrar, **no sale ningún correo**; si el correo falla, el pago queda registrado y la app avisa que no se envió.
   - Elegir **"Pagado"** desde *Editar factura/ticket* ya no la marca pagada directamente: guarda los cambios y abre esta misma ventana de pago.

> **Pagos simultáneos:** antes de abrir *Pagar* y al confirmar, la app verifica con la base que la factura/ticket siga pendiente. Si otra persona la pagó mientras tanto, no se registra de nuevo ni se envía otro correo.
>
> **Datos bancarios:** la columna *Datos de Cuenta*, la ventana de pago y el correo muestran siempre la **cuenta guardada en la factura/ticket** (la que se paga). Si el catálogo de proveedores tiene otra cuenta para ese proveedor, aparece **"⚠️ Distinta al catálogo"** para revisarlo antes de pagar.

### 7.4 Pago en lote

Con varias filas seleccionadas y **"Pagar"** se abre **"Liquidación y Pago en Lote"**:
- Muestra el **total a liquidar** y agrupa las facturas/tickets **por solicitante** (cada uno recibe su propio correo con el desglose).
- **"Enviar aviso de liquidación por email a los solicitantes"** (recomendado, activado por defecto) con la lista de destinatarios.
- Podés adjuntar **un único comprobante de pago** que se envía en todos los correos.
- Opción **"Aplica retenciones"**.
- Solo incluye facturas/tickets **pendientes**: los gastos con tarjeta corporativa o débito (que no se reintegran) quedan afuera aunque estén seleccionados.
- El pago se registra **antes** de enviar los correos: si no se pudo registrar, no se avisa a nadie.
- **"Confirmar y Pagar (N)"** marca todos como Pagados y envía los correos.

> **Constancia en Drive:** igual que el pago individual, el pago **en lote** sube la constancia a la **carpeta de Comprobantes de Pago y Retenciones** (§7.9). Como el lote se usa para **una única transferencia que reintegra varias facturas/tickets**, se sube **un solo archivo** (nombre `SIGLA-Solicitante-AAAAMMDD-Total-ComprobantePago-Lote-…`) y queda vinculado a todas las facturas/tickets del lote. Si después se revierte o elimina una de ellas, el archivo **se conserva** mientras alguna otra factura/ticket lo siga usando.

### 7.5 Retenciones: certificado de retenciones

Cuando un pago se marcó con **"Aplica Retenciones"**, queda en estado **"Pagado - Pend. Retención"** (naranja). Al hacer clic en ese estado se abre **"Cargar Certificado de Retenciones"**:
- Adjuntá el **certificado (AFIP/ARCA)** en PDF o imagen (click, arrastrar o Ctrl+V).
- **"Guardar Certificado"**: lo archiva en Drive (en la **carpeta de Comprobantes de Pago y Retenciones**, o en la del centro de costos si aquella no está configurada), **envía el certificado por correo** al solicitante y pasa la factura/ticket a **"Pagado"** (verde) definitivo.
- Desde acá también podés **"Revertir Pago a Pendiente"**.

### 7.6 Revertir un pago

Una factura/ticket ya pagada puede volver a **Pendiente** (botón **"Revertir"** al pasar el mouse sobre *"Pagado"*, o desde el certificado). La reversión:
- Pide confirmación (**"Sí, revertir pago"**).
- **Envía un correo de aviso** de reversión al solicitante.
- **Manda a la papelera de Google Drive** el comprobante de pago y el certificado de retención asociados (si existían). Se pueden recuperar desde la papelera durante 30 días. Si el comprobante de pago es compartido por un pago en lote, se conserva mientras otra factura/ticket lo use.
- Queda registrada en el Log de Cambios.

### 7.7 Exportar CSV

En *Gestión de Pagos*, **"Exportar CSV"** descarga las facturas/tickets seleccionadas (o todas las filtradas) a una planilla, ideal para conciliaciones y contabilidad. Los textos que empiezan con `=`, `+`, `-` o `@` se exportan con un apóstrofo adelante para que Excel no los ejecute como fórmula.

*Gestión de Pagos* muestra **todas las facturas/tickets**, ordenadas por **fecha de carga** (las más nuevas arriba), **sin filtros por defecto**. Se van mostrando a medida que bajás (scroll), así que para llegar a una de hace meses solo hay que seguir bajando. Período, estado, centro de costos y búsqueda filtran **solo si los elegís**; el período se aplica sobre la fecha de la factura/ticket. *"Seleccionar todos"* selecciona solo las que están a la vista.

### 7.8 Proveedores

La pestaña **"Proveedores"** es el **catálogo oficial** con sus **cuentas bancarias**, que alimenta la opción *Pago a Proveedor*.

- **Tarjetas de estadística:** cantidad de proveedores y facturación total registrada.
- **Buscar / Ordenar:** por nombre, CUIT, email, alias o CBU; orden alfabético, por fecha, por facturación o por cantidad de facturas/tickets.
- **Nuevo Proveedor** (formulario): *Nombre o Razón Social* (obligatorio), *CUIT/CUIL*, **datos bancarios** (Alias, CBU/CVU, Banco, Tipo de Cuenta; cuentas en pesos) y observaciones.
  - **Lectura con IA:** se puede adjuntar una *Constancia de CUIT* o una constancia bancaria (PDF/imagen o Ctrl+V) y la IA completa los campos.
  - **Controles:** alias y CBU/CVU **duplicados están prohibidos**; un CUIT duplicado se permite solo tildando una confirmación.
- **Importar CSV:** pegá filas desde Google Sheets/Excel o subí un archivo `.csv/.tsv`. Detecta columnas y duplicados y muestra una previsualización antes de importar.
- **Ver gastos de un proveedor:** botón **"Gastos"** lleva a *Gestión de Pagos* filtrado por ese proveedor.
- **Editar:** los cambios de nombre, CUIT o cuenta se copian a las facturas/tickets **pendientes** de ese proveedor. Las facturas/tickets **ya pagadas** conservan los datos con los que se pagaron.
- **Pedidos de cambio (colaboradores proponen, Administración aprueba):**
  - Un colaborador puede **dar de alta** un proveedor al instante (también desde la carga de una factura/ticket, con *"Nueva cuenta"*). El alta ya se puede usar y aparece en **Pendientes de revisión** como *"Alta nueva para revisar"*.
  - Si un colaborador **edita** un proveedor existente (por ejemplo, otra cuenta bancaria), el cambio **no se aplica al catálogo**: se envía como **pedido** con un comentario opcional. La cuenta elegida **queda igual en su factura/ticket**, así que nunca se frena la carga. Si vuelve a editar el mismo proveedor, se actualiza su mismo pedido. En la lista de cuentas el proveedor muestra *"⏳ Cambio pendiente"*.
  - **Administración** ve un número en la pestaña **Proveedores** y la sección **"Pendientes de revisión"**: cada pedido muestra quién lo hizo, cuándo, el comentario y solo lo que cambia (*antes → pedido*; los cambios de CBU/alias en rojo). Botones: **Aprobar** (aplica solo lo pedido y actualiza las facturas/tickets pendientes de ese proveedor), **Editar y aprobar** (corregir antes de aplicar) y **Rechazar** (con motivo; en un alta nueva se puede eliminar también el proveedor). Si el proveedor cambió después del pedido, la tarjeta lo avisa.
  - **Correos:** cuando un pedido cambia **CBU o alias**, les llega un aviso a los administradores. Quien hizo el pedido recibe un correo cuando se aprueba o se rechaza (con el motivo).
  - Todo queda en el **Log de Cambios** (pedido, aprobado, rechazado).
- **Eliminar:** si el proveedor tiene facturas/tickets pendientes vinculadas, la aplicación **desvincula los datos de cuenta** de esas facturas/tickets pero **conserva el nombre/factura** (las pagadas no se modifican).

### 7.9 Centros de Costos

La pestaña **"Centro de Costos"** gestiona las **siglas** y su vínculo con **carpetas de Google Drive**.
- **Nuevo Centro de Costos:** *Sigla* (mayúsculas, hasta 8 caracteres), *Nombre* (obligatorio), *Link de Google Drive* (pegás la URL de la carpeta y el nombre se detecta solo) y *Emails en copia* (las personas que se ponen en CC de todo correo relacionado con ese centro de costos).
- **Tabla:** Sigla (clic para copiar), Nombre, Emails en Copia, Carpeta/Link de Drive y acciones (editar en línea / eliminar).
- **Renombrar** un centro de costos (o una categoría) lo actualiza en **todas** las facturas/tickets de la base, no solo en las que se ven en pantalla.
- **Cambio de carpeta (por ejemplo, la del año nuevo):** al editar el link, el nombre de la carpeta se lee solo en Drive; si al guardar todavía no llegó, se lee en ese momento. Desde ese momento las facturas/tickets nuevas de ese centro se suben a la carpeta nueva (las ya subidas quedan en la anterior). Si no se puede leer el nombre (link incorrecto o la cuenta institucional sin acceso a la carpeta), se guarda el link igual y la app lo avisa.
- **«Actualizar nombres desde Drive»:** lee en Drive el nombre de la carpeta de cada centro de costos y lo actualiza si cambió; lista los que no se pudieron leer.
- **Carpeta de Comprobantes de Pago y Retenciones** (recuadro arriba de todo, *no es un centro de costos*): acá se define **una única carpeta de Drive** donde van **todos** los comprobantes de pago y certificados de retención, sin importar el centro de costos del gasto. Pegás el link de la carpeta (el nombre se detecta solo), **"Guardar"**; se puede **"Cambiar carpeta"** o **"Quitar"**. Solo los administradores pueden modificarla. Mientras no esté configurada, esos archivos van a la carpeta del centro de costos. Cambiarla **no mueve** los archivos ya subidos.

> Los **totales por centro de costos** no se muestran en esta pestaña; se obtienen exportando o filtrando en *Gestión de Pagos*.

### 7.10 Usuarios y Roles

La pestaña **"Usuarios / Roles"** administra quién puede entrar y con qué permisos.
- **Solo entran las personas de esta tabla.** No hay administradores fijos en el código ni acceso automático por dominio: una cuenta @isf-argentina.org también tiene que estar en la tabla.
- **Habilitar Usuario / Admin:** *Correo (Google)* obligatorio, *Nombre*, **Rol** (por defecto Colaborador / Rendidor; o Administrador / Finanzas) y opción **"Poner en copia en emails salientes"** (CC global).
- **Tabla:** cada usuario con su rol (botones **Admin** / **Colaborador** que cambian el rol al instante), el toggle de CC en emails, notas y fecha.
- Al dar de alta un usuario se le envía un **correo de bienvenida** automático.
- **Eliminar** un usuario le quita el acceso de inmediato (en la app y en el servidor, en menos de un minuto). Solo vuelve a entrar si un admin lo agrega de nuevo.
- **Protección:** no se puede quitar ni degradar al **último administrador**, ni eliminar tu propio usuario.
- **Alertas de cambios bancarios:** cuando alguien carga o cambia datos bancarios, el aviso se envía a **todos los administradores** de la tabla.
- **Un registro por persona:** las primeras versiones guardaban a cada usuario con una clave "limpia" (`juan_isf-argentina_org`). La app los unifica sola al registro con el email (`juan@isf-argentina.org`) cuando entra un administrador: si había dos, se conserva el rol del registro con email y la diferencia queda anotada en el Log de Cambios.

> **Instalación inicial:** si la tabla no tiene ningún administrador, el servidor da de alta como admin las cuentas indicadas en la variable de entorno `ADMIN_EMAILS` (separadas por coma). Con al menos un admin en la tabla, esa variable no tiene efecto.

### 7.11 Sistema y Métricas

La pestaña **"Sistema"** es el tablero operativo (uso y costos), con actualización automática cada 30 segundos.
- **KPIs:** espacio ocupado en Firestore (sobre 1 GB), gasto de APIs del mes actual y anterior, y la variación intermensual.
- **Espacio Firestore:** cuánto pesa cada colección de datos. (Las imágenes pesadas viven en Drive, no en Firestore.)
- **Motor de IA para leer facturas/tickets:** elegí **Google Gemini** (por defecto) o **Anthropic Claude** y, en Claude, el modelo: **Opus 5.5** (el más capaz), **Sonnet 5.5** (equilibrio) o **Haiku 5.5** (el más económico). Se aplica a la carga de facturas/tickets y a la lectura de constancias de proveedores, y se guarda con **"Guardar motor de IA"**. Incluye la **tabla de costos** de cada modelo (por millón de tokens y estimado por factura/ticket, en USD y ARS). Si Claude no responde o falta su clave en el servidor, la lectura **sigue automáticamente con Gemini** y queda anotado en el registro de llamadas.
- **Consumo de APIs:** costos de **Gemini (IA/OCR)**, **Claude (OCR)**, **Google Drive**, **Gmail** y **Firestore**, con conversión USD→ARS.
- **Estado de servicios:** salud de cada integración (Operativo / Configurado).
- **Auditoría de llamadas:** registro cronológico de cada llamada a las APIs (con opción de limpiar logs).

**Enlaces de Google Drive** (pestañas *Resumen* y *Almacenamiento*): el botón **«Chequear enlaces de Google Drive»** revisa todas las facturas/tickets de la base, con barra de avance. Para cada una:
- si el archivo está en Drive, queda con el ícono de color;
- si no tenía el enlace pero el archivo está (por ejemplo, se cerró la app mientras subía), lo **vuelve a vincular**;
- si el archivo no está (nunca se subió o se borró), queda **marcada en gris para todos** hasta que se vuelva a subir con **Reemplazar** en el visor (o se suba sola desde el dispositivo donde se cargó).

Al terminar muestra el resumen (chequeadas, en Drive, sin archivo, no se pudieron chequear) y la **lista de las que no tienen archivo** (fecha, quién la cargó, proveedor, centro de costos y monto).

### 7.12 Log de Cambios y Auditoría

La pestaña **"Log de Cambios"** registra **en tiempo real** todo lo que se crea, modifica o elimina en Centros de Costos, Proveedores, Facturas/tickets, Categorías y Usuarios.
- **Contadores rápidos** (total de eventos, hoy, por módulo).
- **Filtros:** búsqueda, período (Hoy / 7 / 30 días / Todos) y por módulo.
- **Detalle campo a campo:** cada evento se puede expandir para ver el **valor anterior → valor nuevo**.
- **Exportar CSV** de la auditoría.
- **"Inicializar y Borrar Log"** (solo administradores): operación irreversible que vacía el historial (deja un registro de quién lo hizo).

---

## 8. Cómo funciona por detrás (arquitectura)

*(Sección orientativa para administradores técnicos.)*

La aplicación es un frontend **React + TypeScript** servido junto a un backend **Express** (`server.ts`) que actúa como intermediario centralizado hacia los servicios de Google. Los datos estructurados viven en **Firebase Firestore**.

### 8.1 Inteligencia Artificial (Google Gemini)
- Lee facturas/tickets (OCR) y constancias de proveedores.
- **Modelo:** `gemini-3.7-flash` como principal, con respaldo automático a variantes más livianas si hay saturación.
- **Costos registrados:** ~US$ 0,75 por millón de tokens de entrada y ~US$ 3,75 por millón de salida. Cada operación queda registrada para el tablero de costos (conversión a pesos con el dólar oficial del Banco Nación, venta, que el servidor consulta solo en fuentes públicas y renueva cada 3 horas).

### 8.1b Claude (Anthropic) como motor alternativo de lectura
- Opcional: se elige en **Sistema → Motor de IA para leer facturas/tickets**. Usa las mismas instrucciones y el mismo esquema que Gemini, con respuesta JSON estructurada.
- **Clave:** el servidor necesita la variable de entorno `ANTHROPIC_API_KEY` (clave de la consola de Anthropic, con facturación propia). Sin ella, la lectura sigue con Gemini.
- **Formatos:** JPG, PNG, WebP, GIF y PDF. Las fotos HEIC se leen con Gemini.
- **Costos (USD por millón de tokens, entrada / salida):** Opus 5.5 $4 / $20 · Sonnet 5.5 $2 / $10 · Haiku 5.5 $0,10 / $0,50. Cada lectura registra su costo real en Sistema.

### 8.2 Archivo en Google Drive
- Cada **centro de costos** tiene su **carpeta propia** en Drive, donde se archivan las **facturas y tickets**.
- Los **comprobantes de pago** y **certificados de retención** van todos a una **carpeta aparte** ("Comprobantes de Pago y Retenciones"), configurada en la pestaña Centro de Costos (§7.9).
- **Nomenclatura de archivos:** `SIGLA-Nombre Solicitante-AAAAMMDD-Monto.ext` (ej. `GPA-Juan Perez-20260514-15400.pdf`). Los comprobantes de pago llevan el sufijo `-ComprobantePago-` y los certificados `-CertificadoRetencion-`.
- **Avance de la subida:** mientras se suben facturas/tickets aparece abajo un panel con una barra de progreso por archivo (*Enviando… %* y luego *Guardando en Drive…*) y el aviso **«No cierres la app hasta que termine»**. Si se intenta cerrar o recargar la pestaña con subidas en curso, el navegador pide confirmación (en celulares algunos navegadores no muestran ese aviso).
- **Reintento automático:** si una subida quedó sin terminar (se cerró la app o se cortó la conexión), al volver a abrir la app en ese dispositivo se retoma sola: primero se fija si el archivo ya llegó a Drive y, si no, lo vuelve a subir con la copia guardada en el dispositivo.
- **Registro y chequeo de la subida:** apenas Drive confirma la subida, el servidor chequea que el archivo exista y lo deja anotado en el gasto, aunque la persona cierre la app o el celular suspenda la pestaña mientras sube.
- **Ícono de Drive:** refleja un **estado guardado en el gasto, el mismo para todos**: de color (abre el archivo) si la factura/ticket está en Drive; **gris** si no tiene archivo o si el último chequeo dio que no está (con la leyenda *«No está en Drive»*). Para revisar todas las facturas/tickets se usa **Sistema → Enlaces de Google Drive** (§7.11).
- **Al editar una factura/ticket ya subida:** si cambia algo que forma el nombre del archivo (centro de costos, fecha o monto), el archivo de Drive se **renombra**; y si cambia el centro de costos, además se **mueve a la carpeta del nuevo centro**. Es el mismo archivo (conserva su enlace), no una copia. Si Drive no responde, los cambios se guardan igual y la app avisa que el archivo quedó como estaba.
- Todo se sube de forma **centralizada en nombre de la cuenta institucional maestra** (la del *refresh token* guardado en el servidor). Así, ningún colaborador necesita acceso propio a Drive. Soporta Unidades Compartidas.

### 8.3 Correos (Gmail API)
- Todos los correos son plantillas HTML institucionales, enviadas priorizando la cuenta central para mantener la identidad de ISF.
- **Copia (CC) automática:** se combinan (1) usuarios marcados como "copiar en todos los correos", (2) los emails configurados en el centro de costos del gasto y (3) cualquier CC explícito. Se quita al destinatario principal y se eliminan duplicados.

### 8.4 Base de datos (Firestore)
- **Centralizada y compartida:** todos ven el mismo conjunto de datos, **sincronizado en tiempo real** entre dispositivos.
- **Colecciones:** `expenses` (facturas/tickets), `vendors` (proveedores), `cost_centers`, `categories`, `app_users` (usuarios y roles), `user_preferences`, `audit_logs`, `api_usage_logs`, `system_health`.
- **Las imágenes/archivos binarios nunca se guardan en Firestore**, solo en Drive; en Firestore quedan los datos livianos y los enlaces.

### 8.5 Autenticación
- **Usuarios:** Google OAuth con permisos mínimos (identidad, email, perfil).
- **Operaciones sobre Drive/Gmail:** centralizadas en el servidor con un *refresh token* maestro guardado en variables de entorno (`GOOGLE_REFRESH_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). La clave de Gemini se guarda como `GEMINI_API_KEY`.

---

## 9. Seguridad y privacidad

- **Acceso restringido:** solo entran las personas de la **tabla de usuarios** (colección `app_users`). No hay emails fijos en el código ni acceso por dominio; las reglas de Firestore y el servidor consultan esa tabla.
- **Datos bancarios:** se usan exclusivamente para reintegros y transferencias. La política de privacidad de la app aclara que **no se venden ni ceden** datos personales a terceros.
- **Permisos de Google mínimos** para los usuarios; las operaciones sensibles (Drive/Gmail) las hace el servidor con la cuenta institucional.
- **Trazabilidad:** cada cambio relevante queda en el Log de Cambios y cada llamada a API en la auditoría del sistema. El servidor registra el autor según la cuenta con la que se inició sesión (no se puede registrar a nombre de otra persona).
- **Correos institucionales:** salen de la cuenta central. Un **colaborador** solo puede enviar a su propia cuenta, a usuarios de la tabla de usuarios y a los emails en copia de los centros de costos. Los correos a proveedores u otros externos los envía **Administración**. Hay un límite de envíos por hora por usuario.
- **Archivos en Google Drive:** el servidor solo modifica archivos que estén en las **carpetas registradas** (centros de costos y carpeta de Comprobantes de Pago y Retenciones). Un colaborador solo puede reemplazar o quitar archivos que subió él mismo. Nada se borra definitivamente: los archivos reemplazados o quitados van a la **papelera de Drive**.
- **Reglas de Firestore:** `firestore.rules` restringe cada colección por rol (Colaborador / Admin) y se publica desde la consola de Firebase (pestaña *Security*).
- **Cerrar sesión borra los datos de este navegador:** facturas/tickets, archivos cacheados, usuarios y la caché de la base. Los datos bancarios de tu perfil se guardan en tus preferencias privadas y se recuperan al volver a entrar. Útil en computadoras compartidas.
- **Documentos legales:** desde el pie de página se accede a la **Política de Privacidad** y a los **Términos y Condiciones**. Contacto institucional: `admin@isf-argentina.org`.

---

## 10. Preguntas frecuentes y resolución de problemas

**No puedo iniciar sesión / "Acceso denegado".**
Tu correo no está habilitado. Pedile a un administrador que te agregue en *Usuarios / Roles*.

**Cargué una factura/ticket pero no puedo editarla (aparece un candado).**
Ya fue pagada. Las facturas/tickets pagadas quedan bloqueadas. Si hay que corregirla, Administración puede **revertir el pago** a pendiente y luego editarla.

**La IA no detectó el monto o la fecha.**
La fila queda marcada como *"Falta Monto o Fecha"*. Completá esos campos a mano en la tabla y guardá. Podés usar **"Reintentar"** para reanalizar.

**Salió un aviso de que la factura "no es CUIT ISF".**
La factura/ticket no figura a nombre de Ingeniería Sin Fronteras. Verificá el destinatario; podés continuar igual con **"Aceptar"** si corresponde.

**La factura/ticket dice "Fallo Drive".**
La subida a Google Drive falló (o quedó *"Subida trabada"*). Usá **"Reintentar"** junto al estado, en *Mis Gastos*. El dato contable ya quedó guardado igual. Si el archivo ya no está en ese navegador, usá **"Reemplazar"** en el visor para volver a adjuntarlo. Al **cerrar sesión** con subidas pendientes, la app avisa antes, porque esos archivos se borran del navegador.

**¿Dónde quedan archivadas las fotos de las facturas?**
En la **carpeta de Google Drive del centro de costos** correspondiente, con nombre estandarizado. Se accede desde el ícono de carpeta en la fila o desde el visor. Los comprobantes de pago y certificados de retención, en cambio, quedan en la carpeta única de **Comprobantes de Pago y Retenciones** (§7.9).

**Necesito reintegrar a alguien pero no tengo su CBU.**
Usá **"Pedir Datos"** en *Gestión de Pagos* para enviarle el pedido por correo.

**¿Puedo pagar muchas facturas/tickets juntas?**
Sí: seleccioná varias filas en *Gestión de Pagos* y usá **"Pagar"** (pago en lote).

---

## 11. Anexos

### 11.1 Categorías de gasto (por defecto)
Materiales de Construcción e Instalación · Herramientas y Equipamiento · Transporte, Combustible y Peajes · Alojamiento y Hospedaje · Alimentos y Viáticos · Honorarios y Servicios Profesionales · Librería, Impresiones y Papelería · Comunicaciones, Envíos y Telefonía · Eventos, Talleres y Capacitación · Servicios Básicos y Mantenimiento · Insumos y Papelería de Oficina · Otros Gastos Operativos.

### 11.2 Centros de costos (siglas de ejemplo, precargados)
`ALSE` Alquileres y Servicios Sedes · `CAHO`/`CAMA` Campaña Vía Pública · `CAPA` Capacitación Staff · `CAPO` Caranchi Pozo · `UNLAM` Curso UNLaM · `UTNBA` Curso UTN · `COES` Complejo Esperanza · `GADM` Gastos de Administración · `DIFU` Gastos de Difusión · `GAEV` Gastos Eventos · `GOFI` Gastos Oficina · `GTOR` Gastos Organización · `GAPL` Gastos Plataformas · `GPA` Gastos Proyectos de Agua · `GPMS` Gastos Proyectos (Materiales y Servicios) · `GRAM` Gramilla‑Herrera · `HONO` Honorarios · `AURO` Isauro‑La Boca · `ETER` Libertad Eterna‑Tigre · `MOEV` Movilidad Eventos · `SEAP` SEAP Crece desde Abajo · `SEPAU` Seguros y Patentes Autos · `SECO` Seminario Co Diseño · `SEAA` Service y Arreglos Autos · `SECC` Servicios para Call · `TELE` Teléfono · `VIPR` Viajes a Proyectos · `VIAT` Viáticos Staff · `PACO` Paso Grande y Copo · `U47` U47 Espacio para las Infancias.
*(El catálogo real se administra desde la pestaña Centro de Costos.)*

### 11.3 Estados de una factura/ticket
- **Pendiente** — falta liquidar el reintegro o el pago al proveedor.
- **Pagado** — reintegro/pago confirmado.
- **Pagado - Pend. Retención** — pagado, falta subir el certificado de retención.
- **Directo** — pago institucional (tarjeta corporativa o débito Galicia); no requiere reintegro.

### 11.4 Versionado
La versión se muestra en el pie de página. Toda modificación al proyecto debe incrementar el número de versión en `src/version.ts` y `package.json` (según la política del repositorio).

**Aviso de versión nueva:** la app consulta cada 5 minutos (y al volver a la pestaña) la versión publicada en el servidor. Si hay una más nueva que la que tenés abierta, aparece arriba el aviso **"Hay una versión nueva de la aplicación"** con **"Actualizar ahora"** (recarga la página con la última versión) y **"Más tarde"** (lo oculta 30 minutos). Conviene guardar lo que estés cargando antes de actualizar.

---

*Manual generado a partir del código fuente del repositorio `factura_isf`. Ante dudas de negocio, la fuente de verdad es el comportamiento de la aplicación y el equipo de Administración y Finanzas de ISF Argentina.*
