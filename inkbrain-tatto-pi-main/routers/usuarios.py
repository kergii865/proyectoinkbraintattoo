# routers/usuarios.py
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, field_validator

from database import get_db_connection
from services import limites, mfa
from services.limites import ENLACES_IP, LOGIN_CUENTA, LOGIN_IP, REENVIO_CUENTA, REENVIO_IP, REGISTRO_IP
from services.cifrado import cifrar, descifrar
from services.correo import enviar_correo_verificacion, enviar_invitacion, normalizar_correo
from services.seguridad import (
    ALCANCE_CONFIGURAR_MFA,
    ALCANCE_MFA,
    borrar_cookies_sesion,
    nuevo_token_csrf,
    origen_permitido,
    poner_cookies_sesion,
    correo_sin_confirmar,
    crear_token_desafio,
    leer_token,
    usuario_configurando_mfa,
    crear_token_sesion,
    cuenta_de_baja,
    hash_token,
    HORAS_VALIDEZ_ENLACE,
    HORAS_VALIDEZ_INVITACION,
    hashear_contrasena,
    nuevo_token_verificacion,
    requiere_rol,
    usuario_actual,
    usuario_publico,
    validar_contrasena,
    verificar_contrasena,
)

router = APIRouter(
    prefix="/usuarios",
    tags=["Módulo de Usuarios"]
)

SEGUNDOS_ENTRE_REENVIOS = 60


class PeticionRegistrarUsuario(BaseModel):
    nombre: str = Field(min_length=2, max_length=80)
    email: str = Field(max_length=254)
    contrasena: str
    # Solo se registran clientes. Los tatuadores los da de alta el administrador (routers/admin.py).
    rol: str = "cliente"

    @field_validator("nombre")
    @classmethod
    def nombre_limpio(cls, valor: str) -> str:
        valor = " ".join(valor.split())
        if len(valor) < 2:
            raise ValueError("Escribe tu nombre.")
        return valor

    @field_validator("contrasena")
    @classmethod
    def contrasena_segura(cls, valor: str) -> str:
        return validar_contrasena(valor)

    @field_validator("rol")
    @classmethod
    def solo_clientes(cls, valor: str) -> str:
        if valor != "cliente":
            raise ValueError("Las cuentas de tatuador las da de alta el administrador del estudio.")
        return valor


class PeticionLogin(BaseModel):
    email: str = Field(max_length=254)
    contrasena: str = Field(max_length=200)


class PeticionVerificar(BaseModel):
    token: str = Field(min_length=20, max_length=200)


class PeticionReenviar(BaseModel):
    email: str = Field(max_length=254)


class PeticionAceptarInvitacion(BaseModel):
    token: str = Field(min_length=20, max_length=200)
    contrasena: str

    @field_validator("contrasena")
    @classmethod
    def contrasena_segura(cls, valor: str) -> str:
        return validar_contrasena(valor)


class PeticionCodigoMFA(BaseModel):
    codigo: str = Field(min_length=6, max_length=20)


class PeticionLoginMFA(PeticionCodigoMFA):
    desafio: str = Field(max_length=2000)


class PeticionDesactivarMFA(PeticionCodigoMFA):
    contrasena: str = Field(max_length=200)


MAX_FALLOS_MFA = 5
MINUTOS_BLOQUEO_MFA = 10


def _sesion(usuario: dict, respuesta: Response) -> dict:
    """Abre la sesión: el token va en la cookie HttpOnly, nunca en el cuerpo (el JavaScript no lo ve)."""
    csrf = nuevo_token_csrf()
    poner_cookies_sesion(respuesta, crear_token_sesion(usuario, csrf), csrf)
    return {"status": "success", "usuario": usuario_publico(usuario), "csrf": csrf}


def _entrar(cursor, usuario: dict, respuesta: Response, mensaje: str | None = None) -> dict:
    """
    Después de comprobar la contraseña (o el enlace del correo): si la cuenta tiene verificación en dos
    pasos, en lugar de la sesión devuelve un desafío para pedir el código. Un administrador sin segundo
    factor recibe un desafío para activarlo antes de entrar.
    """
    cursor.execute("SELECT mfa_activo FROM usuarios WHERE id = %s;", (usuario["id"],))
    usuario = {**usuario, "mfa_activo": cursor.fetchone()["mfa_activo"]}
    extra = {"mensaje": mensaje} if mensaje else {}
    publico = {"nombre": usuario["nombre"], "email": usuario["email"], "rol": str(usuario["rol"]).lower()}
    if usuario["mfa_activo"]:
        return {"status": "mfa_requerido", "mfa_requerido": True, "desafio": crear_token_desafio(usuario, ALCANCE_MFA), "usuario": publico, **extra}
    if str(usuario["rol"]).lower() == "admin":
        return {"status": "configurar_mfa", "configurar_mfa": True, "desafio": crear_token_desafio(usuario, ALCANCE_CONFIGURAR_MFA), "usuario": publico, **extra}
    return {**_sesion(usuario, respuesta), **extra}


def _contexto_mfa(usuario_id) -> str:
    return f"usuarios.mfa_secreto:{usuario_id}"


@router.post("", status_code=201)
@router.post("/registrar", status_code=201, include_in_schema=False)  # ruta anterior
def registrar_usuario(usuario: PeticionRegistrarUsuario, request: Request):
    """
    Crea la cuenta sin activar y envía un enlace de confirmación al correo.
    Solo acepta correos bien escritos de dominios que existen y reciben mensajes.
    La cuenta no puede iniciar sesión hasta confirmar el correo.
    """
    ip = limites.ip_de(request)
    limites.comprobar((REGISTRO_IP, ip))
    limites.anotar((REGISTRO_IP, ip))
    email = normalizar_correo(usuario.email)
    token, token_hash = nuevo_token_verificacion()

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id FROM usuarios WHERE LOWER(email) = %s;", (email,))
        if cursor.fetchone():
            raise HTTPException(
                status_code=409,
                detail="Ese correo ya tiene una cuenta. Inicia sesión o pide un nuevo enlace de confirmación.",
            )

        cursor.execute(
            """
            INSERT INTO usuarios (nombre, email, password_hash, rol, email_verificado,
                                  verificacion_token_hash, verificacion_expira, verificacion_enviada_en)
            VALUES (%s, %s, %s, %s, FALSE, %s, NOW() + %s * INTERVAL '1 hour', NOW()) RETURNING id;
            """,
            (usuario.nombre, email, hashear_contrasena(usuario.contrasena), "cliente", token_hash, HORAS_VALIDEZ_ENLACE),
        )
        nuevo_id = cursor.fetchone()["id"]

        # Si el correo no se puede enviar, no se guarda la cuenta: así la persona puede volver a intentarlo.
        enviar_correo_verificacion(email, usuario.nombre, token)
        conn.commit()

        return {
            "status": "success",
            "mensaje": "Cuenta creada. Te enviamos un enlace para confirmar tu correo.",
            "usuario_id": str(nuevo_id),
            "email": email,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        print(f"Error al registrar usuario: {e}", flush=True)
        raise HTTPException(status_code=400, detail="No se pudo crear la cuenta.")
    finally:
        cursor.close()
        conn.close()


@router.post("/verificar")
def verificar_correo(peticion: PeticionVerificar, request: Request, respuesta: Response, _: None = Depends(origen_permitido)):
    """
    Activa la cuenta con el token del enlace enviado por correo e inicia la sesión.
    El enlace sirve una sola vez y vence a las 24 horas.
    """
    ip = limites.ip_de(request)
    limites.comprobar((ENLACES_IP, ip))
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            UPDATE usuarios
            SET email_verificado = TRUE, verificacion_token_hash = NULL, verificacion_expira = NULL
            WHERE verificacion_token_hash = %s AND verificacion_expira > NOW()
              AND activo AND NOT invitacion_pendiente
            RETURNING id, nombre, email, rol;
            """,
            (hash_token(peticion.token),),
        )
        usuario = cursor.fetchone()
        if not usuario:
            limites.anotar((ENLACES_IP, ip))
            raise HTTPException(
                status_code=400,
                detail="El enlace no es válido o ya venció. Pide uno nuevo desde la pantalla de inicio de sesión.",
            )
        conn.commit()
        return _entrar(cursor, usuario, respuesta, "¡Correo confirmado! Tu cuenta ya está activa.")
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/reenviar-verificacion")
def reenviar_verificacion(peticion: PeticionReenviar, request: Request):
    """
    Envía un enlace nuevo si la cuenta existe y no está confirmada. Responde lo mismo en todos los
    casos para no revelar qué correos están registrados, y limita a un envío por minuto.
    """
    respuesta = {
        "status": "success",
        "mensaje": "Si ese correo tiene una cuenta pendiente de confirmar, te enviamos un enlace nuevo.",
    }
    ip = limites.ip_de(request)
    correo_escrito = peticion.email.strip().lower()
    # El límite por cuenta aplica exista o no la cuenta: así no revela qué correos están registrados
    limites.comprobar((REENVIO_CUENTA, correo_escrito), (REENVIO_IP, ip))
    limites.anotar((REENVIO_CUENTA, correo_escrito), (REENVIO_IP, ip))
    try:
        email = normalizar_correo(peticion.email)
    except HTTPException:
        return respuesta

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            SELECT id, nombre, rol, email_verificado, activo, invitacion_pendiente,
                   COALESCE(verificacion_enviada_en > NOW() - %s * INTERVAL '1 second', FALSE) AS muy_pronto
            FROM usuarios WHERE LOWER(email) = %s FOR UPDATE;
            """,
            (SEGUNDOS_ENTRE_REENVIOS, email),
        )
        usuario = cursor.fetchone()
        if not usuario or not usuario["activo"] or usuario["email_verificado"] or usuario["muy_pronto"]:
            return respuesta

        # Una cuenta invitada (tatuador o administrador) que aún no se activa recibe otra invitación
        invitado = usuario["invitacion_pendiente"]
        horas = HORAS_VALIDEZ_INVITACION if invitado else HORAS_VALIDEZ_ENLACE
        token, token_hash = nuevo_token_verificacion()
        cursor.execute(
            """
            UPDATE usuarios SET verificacion_token_hash = %s, verificacion_expira = NOW() + %s * INTERVAL '1 hour',
                                verificacion_enviada_en = NOW()
            WHERE id = %s;
            """,
            (token_hash, horas, usuario["id"]),
        )
        if invitado:
            enviar_invitacion(email, usuario["nombre"], token, horas, usuario["rol"])
        else:
            enviar_correo_verificacion(email, usuario["nombre"], token)
        conn.commit()
        return respuesta
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/aceptar-invitacion")
def aceptar_invitacion(peticion: PeticionAceptarInvitacion, request: Request, respuesta: Response, _: None = Depends(origen_permitido)):
    """
    Una cuenta creada por el estudio (tatuador o administrador) elige su contraseña con el enlace de la
    invitación. Abrir ese enlace también confirma su correo, así que entra directo.
    """
    ip = limites.ip_de(request)
    limites.comprobar((ENLACES_IP, ip))
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            UPDATE usuarios
            SET password_hash = %s, email_verificado = TRUE, invitacion_pendiente = FALSE,
                verificacion_token_hash = NULL, verificacion_expira = NULL
            WHERE verificacion_token_hash = %s AND verificacion_expira > NOW()
              AND invitacion_pendiente AND activo
            RETURNING id, nombre, email, rol;
            """,
            (hashear_contrasena(peticion.contrasena), hash_token(peticion.token)),
        )
        usuario = cursor.fetchone()
        if not usuario:
            limites.anotar((ENLACES_IP, ip))
            raise HTTPException(
                status_code=400,
                detail="La invitación no es válida o ya venció. Pide al administrador que te la reenvíe.",
            )
        conn.commit()
        return _entrar(cursor, usuario, respuesta, "¡Listo! Tu cuenta ya está activa.")
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.post("/login")
def iniciar_sesion(peticion: PeticionLogin, request: Request, respuesta: Response, _: None = Depends(origen_permitido)):
    """
    Devuelve un token de sesión (válido 8 horas) solo si la contraseña es correcta y el correo
    ya fue confirmado. Tras 5 contraseñas incorrectas en una cuenta (o 20 desde la misma IP) en
    15 minutos, responde 429 hasta que pase la ventana, aunque la contraseña sea la correcta.
    """
    credenciales_invalidas = HTTPException(status_code=401, detail="Correo o contraseña incorrectos.")
    email = peticion.email.strip().lower()
    ip = limites.ip_de(request)
    # Antes de comprobar la contraseña: un bloqueo no gasta bcrypt ni revela si acertó
    limites.comprobar((LOGIN_CUENTA, email), (LOGIN_IP, ip))

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "SELECT id, nombre, email, rol, password_hash, email_verificado, activo FROM usuarios WHERE LOWER(email) = %s;",
            (email,),
        )
        usuario = cursor.fetchone()
        if not verificar_contrasena(peticion.contrasena, usuario and usuario["password_hash"]):
            limites.anotar((LOGIN_CUENTA, email), (LOGIN_IP, ip))
            raise credenciales_invalidas
        limites.olvidar((LOGIN_CUENTA, email))

        if not usuario["activo"]:
            raise cuenta_de_baja()
        if not usuario["email_verificado"]:
            raise correo_sin_confirmar()
        return _entrar(cursor, usuario, respuesta)
    finally:
        cursor.close()
        conn.close()


def _comprobar_codigo(cursor, usuario: dict, codigo: str) -> str | None:
    """
    Comprueba un código TOTP o de respaldo y lo marca como usado. Devuelve "totp", "respaldo" o None.
    Tras MAX_FALLOS_MFA códigos incorrectos seguidos, la cuenta no acepta códigos durante un rato.
    """
    if usuario["mfa_bloqueado"]:
        raise HTTPException(
            status_code=429,
            detail=f"Demasiados códigos incorrectos. Espera {MINUTOS_BLOQUEO_MFA} minutos e inténtalo de nuevo.",
        )
    secreto = descifrar(usuario["mfa_secreto"], _contexto_mfa(usuario["id"]))
    paso = mfa.verificar_totp(secreto, codigo, usuario["mfa_ultimo_paso"])
    if paso is not None:
        # Solo si nadie usó ya ese intervalo (dos peticiones al mismo tiempo con el mismo código)
        cursor.execute(
            "UPDATE usuarios SET mfa_ultimo_paso = %s, mfa_fallos = 0 WHERE id = %s AND mfa_ultimo_paso < %s RETURNING id;",
            (paso, usuario["id"], paso),
        )
        if cursor.fetchone():
            return "totp"
    elif usuario["mfa_activo"]:
        restantes = mfa.usar_codigo_respaldo(codigo, usuario["mfa_respaldo"])
        if restantes is not None:
            cursor.execute(
                "UPDATE usuarios SET mfa_respaldo = %s, mfa_fallos = 0 WHERE id = %s AND mfa_respaldo = %s RETURNING id;",
                (restantes, usuario["id"], usuario["mfa_respaldo"]),
            )
            if cursor.fetchone():
                return "respaldo"
    cursor.execute(
        """
        UPDATE usuarios
        SET mfa_fallos = CASE WHEN mfa_fallos + 1 >= %s THEN 0 ELSE mfa_fallos + 1 END,
            mfa_bloqueado_hasta = CASE WHEN mfa_fallos + 1 >= %s THEN NOW() + %s * INTERVAL '1 minute'
                                       ELSE mfa_bloqueado_hasta END
        WHERE id = %s;
        """,
        (MAX_FALLOS_MFA, MAX_FALLOS_MFA, MINUTOS_BLOQUEO_MFA, usuario["id"]),
    )
    return None


def _leer_usuario_mfa(cursor, usuario_id) -> dict | None:
    cursor.execute(
        """
        SELECT id, nombre, email, rol, activo, email_verificado, mfa_activo, mfa_secreto, mfa_ultimo_paso,
               mfa_respaldo, password_hash, COALESCE(mfa_bloqueado_hasta > NOW(), FALSE) AS mfa_bloqueado
        FROM usuarios WHERE id::text = %s FOR UPDATE;
        """,
        (str(usuario_id),),
    )
    return cursor.fetchone()


@router.post("/login/mfa")
def iniciar_sesion_mfa(peticion: PeticionLoginMFA, request: Request, respuesta: Response, _: None = Depends(origen_permitido)):
    """Segundo paso del inicio de sesión: el código de la app autenticadora (o uno de respaldo)."""
    ip = limites.ip_de(request)
    limites.comprobar((ENLACES_IP, ip))
    datos = leer_token(peticion.desafio, (ALCANCE_MFA,))
    if not datos:
        raise HTTPException(status_code=401, detail="El tiempo para escribir el código terminó. Vuelve a iniciar sesión.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        usuario = _leer_usuario_mfa(cursor, datos["sub"])
        if not usuario or not usuario["activo"] or not usuario["mfa_activo"]:
            raise HTTPException(status_code=401, detail="Vuelve a iniciar sesión.")
        tipo = _comprobar_codigo(cursor, usuario, peticion.codigo)
        conn.commit()
        if not tipo:
            limites.anotar((ENLACES_IP, ip))
            raise HTTPException(status_code=401, detail="El código no es correcto o ya se usó.")
        sesion = _sesion(usuario, respuesta)
        if tipo == "respaldo":
            quedan = mfa.respaldo_restantes(_leer_usuario_mfa(cursor, usuario["id"])["mfa_respaldo"])
            sesion["mensaje"] = f"Entraste con un código de respaldo. Te quedan {quedan}."
        return sesion
    finally:
        cursor.close()
        conn.close()


@router.post("/mfa/configurar")
def configurar_mfa(usuario: dict = Depends(usuario_configurando_mfa)):
    """
    Crea el secreto (aún sin activar) y devuelve el QR para escanearlo con la app autenticadora.
    Se activa hasta confirmar un código con /mfa/activar.
    """
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        fila = _leer_usuario_mfa(cursor, usuario["id"])
        if fila["mfa_activo"]:
            raise HTTPException(status_code=409, detail="La verificación en dos pasos ya está activa.")
        # Si ya hay uno pendiente se reutiliza: así abrir la pantalla dos veces no deja un QR viejo inservible
        secreto = descifrar(fila["mfa_secreto"], _contexto_mfa(usuario["id"])) if fila["mfa_secreto"] else None
        if not secreto:
            secreto = mfa.nuevo_secreto()
            cursor.execute(
                "UPDATE usuarios SET mfa_secreto = %s, mfa_ultimo_paso = 0 WHERE id = %s;",
                (cifrar(secreto, _contexto_mfa(usuario["id"])), usuario["id"]),
            )
        conn.commit()
    finally:
        cursor.close()
        conn.close()
    uri = mfa.uri_otpauth(secreto, usuario["email"])
    return {"status": "success", "secreto": secreto, "uri": uri, "qr": mfa.qr_svg(uri)}


@router.post("/mfa/activar")
def activar_mfa(peticion: PeticionCodigoMFA, respuesta: Response, usuario: dict = Depends(usuario_configurando_mfa)):
    """Confirma el primer código de la app y activa el segundo factor. Devuelve los códigos de respaldo (una sola vez)."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        fila = _leer_usuario_mfa(cursor, usuario["id"])
        if fila["mfa_activo"]:
            raise HTTPException(status_code=409, detail="La verificación en dos pasos ya está activa.")
        if not fila["mfa_secreto"]:
            raise HTTPException(status_code=409, detail="Primero escanea el código QR.")
        if not _comprobar_codigo(cursor, fila, peticion.codigo):
            conn.commit()
            raise HTTPException(status_code=400, detail="El código no es correcto. Revisa la hora del teléfono y usa el código que aparece ahora.")
        codigos, hashes = mfa.nuevos_codigos_respaldo()
        cursor.execute("UPDATE usuarios SET mfa_activo = TRUE, mfa_respaldo = %s WHERE id = %s;", (hashes, usuario["id"]))
        conn.commit()
        activo = {**fila, "mfa_activo": True}
        return {**_sesion(activo, respuesta), "codigos_respaldo": codigos, "mensaje": "Verificación en dos pasos activada."}
    finally:
        cursor.close()
        conn.close()


@router.post("/mfa/desactivar")
def desactivar_mfa(peticion: PeticionDesactivarMFA, respuesta: Response, usuario: dict = Depends(usuario_actual)):
    """Quita el segundo factor. Pide la contraseña y un código vigente. El administrador no puede quitarlo."""
    if usuario["rol"] == "admin":
        raise HTTPException(status_code=403, detail="La verificación en dos pasos es obligatoria para el administrador.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        fila = _leer_usuario_mfa(cursor, usuario["id"])
        if not fila["mfa_activo"]:
            raise HTTPException(status_code=409, detail="La verificación en dos pasos no está activa.")
        if not verificar_contrasena(peticion.contrasena, fila["password_hash"]):
            raise HTTPException(status_code=400, detail="La contraseña no es correcta.")
        if not _comprobar_codigo(cursor, fila, peticion.codigo):
            conn.commit()
            raise HTTPException(status_code=400, detail="El código no es correcto o ya se usó.")
        cursor.execute(
            """
            UPDATE usuarios SET mfa_activo = FALSE, mfa_secreto = NULL, mfa_respaldo = NULL, mfa_ultimo_paso = 0
            WHERE id = %s;
            """,
            (usuario["id"],),
        )
        conn.commit()
        return {**_sesion({**fila, "mfa_activo": False}, respuesta), "mensaje": "Verificación en dos pasos desactivada."}
    finally:
        cursor.close()
        conn.close()


@router.post("/logout")
def cerrar_sesion(respuesta: Response):
    """Borra las cookies de sesión (el JavaScript no puede borrar la cookie HttpOnly por su cuenta)."""
    borrar_cookies_sesion(respuesta)
    return {"status": "success", "mensaje": "Sesión cerrada."}


@router.get("/yo")
def mi_usuario(usuario: dict = Depends(usuario_actual)):
    """Datos de la sesión actual. El frontend lo usa para saber si el token guardado sigue siendo válido."""
    return {"status": "success", "usuario": usuario}


@router.get("")
@router.get("/obtener", include_in_schema=False)  # ruta anterior
def obtener_usuarios(_: dict = Depends(requiere_rol("admin"))):
    """Lista de todas las cuentas (solo el administrador: incluye correos)."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id, nombre, email, rol, activo, email_verificado FROM usuarios ORDER BY fecha_registro;")
        usuarios = cursor.fetchall()
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "usuarios": usuarios}
