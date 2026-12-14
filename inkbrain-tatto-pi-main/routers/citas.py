# routers/citas.py
import uuid
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from database import get_db_connection
from services.cifrado import DatoAlterado, cifrar, descifrar, huella
from services.firmas import firmar_comprobante
from services.cotizador import COLORES, ESTILOS, TARIFA_BASE_POR_DEFECTO, cotizar_cita, duracion_cita_horas
from services.imagenes import copiar_imagen_ia, es_url_permitida
from services.seguridad import a_hora_estudio, ahora_estudio, requiere_rol, usuario_actual

router = APIRouter(
    prefix="/citas",
    tags=["Módulo de Citas e Historial"]
)
# La agenda y las citas pendientes son de un tatuador: cuelgan de /tatuadores/{id}
router_tatuadores = APIRouter(
    prefix="/tatuadores",
    tags=["Módulo de Citas e Historial"]
)

# Las rutas marcadas "ruta anterior" son los nombres que usaba la API antes de seguir la
# nomenclatura REST (recursos en plural, sin verbos). Se conservan ocultas para no romper clientes
# que aún las llamen; las nuevas son las que se documentan.

FORMATO_FECHA = "%Y-%m-%d %H:%M"

# Estados que ocupan la agenda del tatuador. Una cita cancelada o rechazada libera su horario.
ESTADOS_ACTIVOS = ("pendiente", "confirmada", "reagendada")

# Imagen del diseño: la imagen en base64 (plantilla o foto hecha en el navegador) o la URL del
# generador de IA, que al agendar se copia dentro de la cita. Las URL blob: no sirven fuera del navegador.
MAX_URL_IMAGEN = 2_000
MAX_DATA_URL_IMAGEN = 1_500_000
PREFIJOS_DATA_URL = ("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")


# Quién hace cada acción sale de la sesión, nunca del cuerpo de la petición.
# El precio y la duración los calcula el servidor.
class PeticionAgendarCita(BaseModel):
    tatuador_id: str = Field(max_length=64)
    fecha_cita: str                 # 'YYYY-MM-DD HH:MM', hora del estudio
    estilo: str
    zona_cuerpo: str = Field(min_length=1, max_length=60)
    tamano_cm: float = Field(ge=5, le=50)
    color: str
    descripcion: str | None = Field(default=None, max_length=500)
    notas_adicionales: str | None = Field(default=None, max_length=1000)
    imagen_diseno: str | None = None
    # SHA-256 que calculó el navegador: si no coincide, la imagen se dañó en el camino
    imagen_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    diseno_id: str | None = None

    @field_validator("estilo")
    @classmethod
    def estilo_valido(cls, valor: str) -> str:
        if valor not in ESTILOS:
            raise ValueError(f"Estilo no válido. Opciones: {', '.join(ESTILOS)}.")
        return valor

    @field_validator("color")
    @classmethod
    def color_valido(cls, valor: str) -> str:
        if valor not in COLORES:
            raise ValueError(f"Color no válido. Opciones: {', '.join(COLORES)}.")
        return valor

    @field_validator("descripcion", "notas_adicionales")
    @classmethod
    def texto_limpio(cls, valor: str | None) -> str | None:
        valor = (valor or "").strip()
        return valor or None

    @field_validator("imagen_diseno")
    @classmethod
    def imagen_valida(cls, valor: str | None) -> str | None:
        if not valor:
            return None
        if valor.startswith(("https://", "http://")):
            if len(valor) > MAX_URL_IMAGEN or not es_url_permitida(valor):
                raise ValueError("La imagen del diseño debe venir del generador de InkBrain.")
            return valor
        if valor.startswith(PREFIJOS_DATA_URL):
            if len(valor) > MAX_DATA_URL_IMAGEN:
                raise ValueError("La imagen del diseño es demasiado pesada (máximo ~1 MB).")
            return valor
        return None  # blob: u otra cosa que no se puede ver fuera del navegador del cliente


class PeticionCancelarCita(BaseModel):
    motivo: str | None = Field(default=None, max_length=300)


class PeticionReagendarCita(BaseModel):
    nueva_fecha: str                # 'YYYY-MM-DD HH:MM'
    motivo: str | None = Field(default=None, max_length=300)


class PeticionEstadoCita(BaseModel):
    # El tatuador confirma o rechaza; el cliente cancela (con un motivo opcional)
    estado: Literal["confirmada", "rechazada", "cancelada"]
    motivo: str | None = Field(default=None, max_length=300)


class PeticionReasignarCita(BaseModel):
    tatuador_id: str = Field(max_length=64)


def _id_valido(valor: str, mensaje: str) -> str:
    """Los ids son UUID: uno mal formado es simplemente un recurso que no existe."""
    try:
        return str(uuid.UUID(str(valor)))
    except ValueError:
        raise HTTPException(status_code=404, detail=mensaje)


def _validar_fecha_futura(texto: str) -> datetime:
    try:
        fecha = datetime.strptime(texto, FORMATO_FECHA)
    except ValueError:
        raise HTTPException(status_code=400, detail="Formato inválido. Use 'YYYY-MM-DD HH:MM'")
    if fecha <= ahora_estudio():
        raise HTTPException(status_code=400, detail="La fecha de la cita debe ser posterior al momento actual.")
    return fecha


def _bloquear_agenda(cursor, tatuador_id: str):
    """
    Bloquea la agenda del tatuador hasta el final de la transacción. Así, si dos clientes
    intentan reservar el mismo horario al mismo tiempo, el segundo espera y luego ve
    la cita del primero, en lugar de que ambos pasen la validación.
    """
    cursor.execute("SELECT pg_advisory_xact_lock(hashtext(%s));", (str(tatuador_id),))


def _buscar_choque(cursor, tatuador_id: str, inicio: datetime, horas: float, excluir_cita_id=None):
    """
    Devuelve la primera cita activa del tatuador cuyo horario se cruza con [inicio, inicio + horas).
    Dos citas chocan si una empieza antes de que la otra termine.
    """
    fin = inicio + timedelta(hours=float(horas))
    query = """
        SELECT id, fecha_cita, horas_duracion
        FROM citas
        WHERE tatuador_id = %s
          AND LOWER(estado) IN %s
          AND fecha_cita < %s
          AND fecha_cita + (horas_duracion * INTERVAL '1 hour') > %s
    """
    params = [tatuador_id, ESTADOS_ACTIVOS, fin, inicio]
    if excluir_cita_id is not None:
        query += " AND id <> %s"
        params.append(excluir_cita_id)
    query += " ORDER BY fecha_cita LIMIT 1;"
    cursor.execute(query, params)
    return cursor.fetchone()


def _error_choque(choque) -> HTTPException:
    inicio = choque["fecha_cita"]
    fin = inicio + timedelta(hours=float(choque["horas_duracion"]))
    return HTTPException(
        status_code=409,
        detail=(
            "El tatuador ya tiene una cita en ese horario "
            f"({inicio.strftime(FORMATO_FECHA)} a {fin.strftime('%H:%M')}). Elige otra fecha u hora."
        ),
    )


SELECT_CITA = """
    SELECT c.id, c.cliente_id, cl.nombre AS cliente, c.tatuador_id, t.nombre AS artista,
           c.fecha_cita, c.horas_duracion, c.precio_pactado, c.estado,
           c.estilo, c.zona_cuerpo, c.tamano_cm, c.color, c.descripcion, c.imagen_diseno,
           c.notas_adicionales, c.motivo_reagenda, c.imagen_sha256,
           d.prompt_utilizado, d.s3_url_imagen
    FROM citas c
    LEFT JOIN usuarios cl ON cl.id = c.cliente_id
    LEFT JOIN usuarios t ON t.id = c.tatuador_id
    LEFT JOIN disenos_ia d ON d.id = c.diseno_id
"""


# Datos de la cita que se guardan cifrados (AES-256-GCM). El contexto incluye el id de la cita:
# un valor cifrado solo se descifra en su propia columna y su propia cita.
CAMPOS_CIFRADOS = ("descripcion", "imagen_diseno", "notas_adicionales", "motivo_reagenda")


def _contexto(campo: str, cita_id) -> str:
    return f"citas.{campo}:{cita_id}"


def _descifrar_campos(fila: dict) -> tuple[dict, bool]:
    """Los campos sensibles en claro, y si todos se pudieron leer sin alteraciones."""
    datos, integros = {}, True
    for campo in CAMPOS_CIFRADOS:
        try:
            datos[campo] = descifrar(fila[campo], _contexto(campo, fila["id"]))
        except DatoAlterado:
            print(f"[INTEGRIDAD] La cita {fila['id']} tiene el campo '{campo}' alterado.", flush=True)
            datos[campo], integros = None, False
    return datos, integros


def _numero(valor):
    return float(valor) if valor is not None else None


def _cita(fila: dict) -> dict:
    """Cita con los mismos nombres de campo que usa el frontend."""
    fecha = a_hora_estudio(fila["fecha_cita"])
    imagen_ia = fila["s3_url_imagen"] if str(fila["s3_url_imagen"] or "").startswith("http") else None
    datos, integros = _descifrar_campos(fila)
    # La huella SHA-256 se calculó al guardar la imagen: si ya no coincide, la imagen cambió.
    imagen_integra = not (fila["imagen_sha256"] and huella(datos["imagen_diseno"]) != fila["imagen_sha256"])
    if not imagen_integra:
        print(f"[INTEGRIDAD] La imagen de la cita {fila['id']} no coincide con su huella SHA-256.", flush=True)
    return {
        "id": str(fila["id"]),
        "cliente_id": str(fila["cliente_id"]),
        "cliente": fila["cliente"],
        "tatuador_id": str(fila["tatuador_id"]) if fila["tatuador_id"] else None,
        "artista": fila["artista"] or "Tatuador eliminado",
        "fecha": fecha.strftime("%Y-%m-%d"),
        "hora": fecha.strftime("%H:%M"),
        "duracion_horas": _numero(fila["horas_duracion"]),
        "cotizacion": _numero(fila["precio_pactado"]),
        "estado": str(fila["estado"]).lower(),
        "estilo": fila["estilo"],
        "zona_cuerpo": fila["zona_cuerpo"],
        "tamano_cm": _numero(fila["tamano_cm"]),
        "color": fila["color"],
        "descripcion": datos["descripcion"] or fila["prompt_utilizado"],
        "imagen_diseno": (datos["imagen_diseno"] if imagen_integra else None) or imagen_ia,
        "imagen_sha256": fila["imagen_sha256"] if imagen_integra else None,
        "notas": datos["notas_adicionales"],
        "motivo_reagenda": datos["motivo_reagenda"],
        "datos_integros": integros and imagen_integra,
    }


def _leer_cita(cursor, cita_id) -> dict:
    cursor.execute(SELECT_CITA + " WHERE c.id = %s;", (cita_id,))
    return _cita(cursor.fetchone())


def _cita_del_tatuador_para_cambiar(cursor, cita_id: str, tatuador: dict) -> dict:
    """Cita activa y futura del tatuador de la sesión, bloqueada para modificarla."""
    cursor.execute("SELECT tatuador_id, fecha_cita, horas_duracion, estado FROM citas WHERE id = %s FOR UPDATE;", (cita_id,))
    cita = cursor.fetchone()
    if not cita:
        raise HTTPException(status_code=404, detail="La cita no existe.")
    if str(cita["tatuador_id"]) != tatuador["id"]:
        raise HTTPException(status_code=403, detail="Solo el tatuador asignado puede cambiar esta cita.")
    if str(cita["estado"]).lower() not in ESTADOS_ACTIVOS:
        raise HTTPException(status_code=409, detail=f"La cita está '{cita['estado']}' y ya no se puede cambiar.")
    if a_hora_estudio(cita["fecha_cita"]) <= ahora_estudio():
        raise HTTPException(status_code=409, detail="Esa cita ya pasó.")
    return cita


@router.post("", status_code=201)
@router.post("/agendar", status_code=201, include_in_schema=False)  # ruta anterior
def agendar_cita(pedido: PeticionAgendarCita, cliente: dict = Depends(requiere_rol("cliente"))):
    """
    Registra la cita solo si el horario está libre en la agenda del tatuador elegido.
    Responde 409 si se cruza con otra cita pendiente, confirmada o reagendada.
    El precio sale de la tarifa base del tatuador y la duración del tamaño del tatuaje.
    """
    fecha_validada = _validar_fecha_futura(pedido.fecha_cita)
    tatuador_id = _id_valido(pedido.tatuador_id, "El tatuador seleccionado no existe.")
    diseno_id = _id_valido(pedido.diseno_id, "El diseño no existe.") if pedido.diseno_id else None
    horas = duracion_cita_horas(pedido.tamano_cm)
    imagen = pedido.imagen_diseno
    if imagen and imagen.startswith("data:") and pedido.imagen_sha256 and huella(imagen) != pedido.imagen_sha256:
        raise HTTPException(status_code=422, detail="La imagen del diseño llegó dañada. Vuelve a intentarlo.")
    if imagen and not imagen.startswith("data:"):
        # Se descarga antes de abrir la transacción para no bloquear la agenda mientras tanto.
        # Si falla, se guarda la URL: el tatuador aún puede verla mientras el generador la sirva.
        imagen = copiar_imagen_ia(imagen) or imagen

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        if diseno_id:
            cursor.execute("SELECT id FROM disenos_ia WHERE id = %s;", (diseno_id,))
            if not cursor.fetchone():
                raise HTTPException(status_code=404, detail="El diseño no existe.")

        cursor.execute(
            """
            SELECT u.rol, u.activo, u.email_verificado, COALESCE(p.tarifa_base, %s) AS tarifa_base
            FROM usuarios u LEFT JOIN perfiles_tatuadores p ON p.usuario_id = u.id
            WHERE u.id = %s;
            """,
            (TARIFA_BASE_POR_DEFECTO, tatuador_id),
        )
        tatuador = cursor.fetchone()
        if not tatuador or str(tatuador["rol"]).lower() != "tatuador":
            raise HTTPException(status_code=404, detail="El tatuador seleccionado no existe.")
        if not (tatuador["activo"] and tatuador["email_verificado"]):
            raise HTTPException(status_code=409, detail="Ese tatuador no está recibiendo citas por ahora. Elige otro.")

        _bloquear_agenda(cursor, tatuador_id)
        choque = _buscar_choque(cursor, tatuador_id, fecha_validada, horas)
        if choque:
            raise _error_choque(choque)

        precio = cotizar_cita(pedido.estilo, pedido.tamano_cm, pedido.color, tatuador["tarifa_base"])
        cita_id = str(uuid.uuid4())
        cursor.execute(
            """
            INSERT INTO citas (id, cliente_id, tatuador_id, diseno_id, fecha_cita, precio_pactado, horas_duracion, estado,
                               estilo, zona_cuerpo, tamano_cm, color, descripcion, imagen_diseno, imagen_sha256,
                               notas_adicionales)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'pendiente', %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id;
            """,
            (
                cita_id, cliente["id"], tatuador_id, diseno_id, fecha_validada, precio, horas,
                pedido.estilo, pedido.zona_cuerpo.strip(), pedido.tamano_cm, pedido.color,
                cifrar(pedido.descripcion, _contexto("descripcion", cita_id)),
                cifrar(imagen, _contexto("imagen_diseno", cita_id)),
                huella(imagen),
                cifrar(pedido.notas_adicionales, _contexto("notas_adicionales", cita_id)),
            ),
        )
        cita = _leer_cita(cursor, cursor.fetchone()["id"])
        conn.commit()
        return {"status": "success", "mensaje": "Cita agendada. El tatuador ya puede verla en su agenda.", "cita": cita}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router_tatuadores.get("/{tatuador_id}/agenda")
@router.get("/tatuador/{tatuador_id}/agenda", include_in_schema=False)  # ruta anterior
def agenda_del_tatuador(tatuador_id: str, fecha: str | None = None, _: dict = Depends(usuario_actual)):
    """
    Horarios ocupados del tatuador (citas activas), para que el frontend marque qué horas no
    están disponibles. Con ?fecha=YYYY-MM-DD devuelve solo ese día.
    Solo expone inicio, duración y estado: no datos del cliente.
    """
    tatuador_id = _id_valido(tatuador_id, "El tatuador no existe.")
    query = """
        SELECT id, fecha_cita, horas_duracion, estado
        FROM citas
        WHERE tatuador_id = %s AND LOWER(estado) IN %s
    """
    params = [tatuador_id, ESTADOS_ACTIVOS]
    if fecha:
        try:
            dia = datetime.strptime(fecha, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(status_code=400, detail="Formato de fecha inválido. Use 'YYYY-MM-DD'")
        # Incluye citas que empezaron el día anterior y siguen ocupando este día
        query += " AND fecha_cita < %s AND fecha_cita + (horas_duracion * INTERVAL '1 hour') > %s"
        params += [dia + timedelta(days=1), dia]
    query += " ORDER BY fecha_cita ASC;"

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(query, params)
        ocupados = [
            {
                "cita_id": str(f["id"]),
                "fecha": a_hora_estudio(f["fecha_cita"]).strftime("%Y-%m-%d"),
                "hora": a_hora_estudio(f["fecha_cita"]).strftime("%H:%M"),
                "duracion_horas": float(f["horas_duracion"]),
                "estado": str(f["estado"]).lower(),
            }
            for f in cursor.fetchall()
        ]
    finally:
        cursor.close()
        conn.close()

    return {"status": "success", "tatuador_id": tatuador_id, "total": len(ocupados), "horarios_ocupados": ocupados}


@router.patch("/{cita_id}/cancelar", include_in_schema=False)  # ruta anterior: PATCH /citas/{id}/estado
def cancelar_cita(cita_id: str, peticion: PeticionCancelarCita, cliente: dict = Depends(requiere_rol("cliente"))):
    """
    El cliente cancela su propia cita. Solo se pueden cancelar citas activas y futuras.
    Al quedar 'cancelada', el horario vuelve a estar libre en la agenda del tatuador.
    """
    cita_id = _id_valido(cita_id, "La cita no existe.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "SELECT id, cliente_id, estado, fecha_cita, notas_adicionales FROM citas WHERE id = %s FOR UPDATE;",
            (cita_id,),
        )
        cita = cursor.fetchone()
        if not cita:
            raise HTTPException(status_code=404, detail="La cita no existe.")
        if str(cita["cliente_id"]) != cliente["id"]:
            raise HTTPException(status_code=403, detail="Solo el cliente que agendó la cita puede cancelarla.")
        if str(cita["estado"]).lower() not in ESTADOS_ACTIVOS:
            raise HTTPException(status_code=409, detail=f"La cita ya está '{cita['estado']}' y no se puede cancelar.")
        if a_hora_estudio(cita["fecha_cita"]) <= ahora_estudio():
            raise HTTPException(status_code=409, detail="No se puede cancelar una cita que ya pasó.")

        notas = cita["notas_adicionales"]
        if peticion.motivo:
            contexto = _contexto("notas_adicionales", cita_id)
            try:
                anteriores = descifrar(notas, contexto)
            except DatoAlterado:
                anteriores = None
            nuevas = "\n".join(filter(None, [anteriores, f"Cancelada por el cliente: {peticion.motivo}"]))
            notas = cifrar(nuevas, contexto)
        cursor.execute(
            "UPDATE citas SET estado = 'cancelada', notas_adicionales = %s WHERE id = %s;",
            (notas, cita_id),
        )
        actualizada = _leer_cita(cursor, cita_id)
        conn.commit()
        return {"status": "success", "mensaje": "Cita cancelada. El horario quedó libre.", "cita": actualizada}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.patch("/{cita_id}/estado")
def cambiar_estado_cita(cita_id: str, peticion: PeticionEstadoCita, usuario: dict = Depends(usuario_actual)):
    """
    Cambia el estado de la cita. El tatuador asignado la confirma o la rechaza; el cliente que la
    agendó la cancela. Rechazarla o cancelarla libera el horario.
    """
    if peticion.estado == "cancelada":
        if usuario["rol"] != "cliente":
            raise HTTPException(status_code=403, detail="Solo el cliente que agendó la cita puede cancelarla.")
        return cancelar_cita(cita_id, PeticionCancelarCita(motivo=peticion.motivo), usuario)
    if usuario["rol"] != "tatuador":
        raise HTTPException(status_code=403, detail="Solo el tatuador asignado puede confirmar o rechazar la cita.")
    tatuador = usuario
    cita_id = _id_valido(cita_id, "La cita no existe.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cita = _cita_del_tatuador_para_cambiar(cursor, cita_id, tatuador)
        if str(cita["estado"]).lower() == peticion.estado:
            raise HTTPException(status_code=409, detail=f"La cita ya está {peticion.estado}.")
        cursor.execute("UPDATE citas SET estado = %s WHERE id = %s;", (peticion.estado, cita_id))
        actualizada = _leer_cita(cursor, cita_id)
        conn.commit()
        return {"status": "success", "mensaje": f"Cita {peticion.estado}.", "cita": actualizada}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.patch("/{cita_id}/fecha")
@router.patch("/{cita_id}/reagendar", include_in_schema=False)  # ruta anterior
def reagendar_cita(cita_id: str, peticion: PeticionReagendarCita, tatuador: dict = Depends(requiere_rol("tatuador"))):
    """
    El tatuador mueve una de sus citas a otra fecha y hora. La nueva fecha debe estar libre
    en su agenda (sin contar la propia cita). La cita queda en estado 'reagendada'.
    """
    cita_id = _id_valido(cita_id, "La cita no existe.")
    nueva_fecha = _validar_fecha_futura(peticion.nueva_fecha)
    motivo = (peticion.motivo or "").strip() or None

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        _bloquear_agenda(cursor, tatuador["id"])
        cita = _cita_del_tatuador_para_cambiar(cursor, cita_id, tatuador)
        choque = _buscar_choque(cursor, tatuador["id"], nueva_fecha, cita["horas_duracion"], excluir_cita_id=cita_id)
        if choque:
            raise _error_choque(choque)

        cursor.execute(
            "UPDATE citas SET fecha_cita = %s, estado = 'reagendada', motivo_reagenda = %s WHERE id = %s;",
            (nueva_fecha, cifrar(motivo, _contexto("motivo_reagenda", cita_id)), cita_id),
        )
        actualizada = _leer_cita(cursor, cita_id)
        conn.commit()
        return {"status": "success", "mensaje": "Cita reagendada.", "cita": actualizada}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router_tatuadores.get("/{tatuador_id}/citas-pendientes")
@router.get("/tatuador/{tatuador_id}/pendientes", include_in_schema=False)  # ruta anterior
def citas_pendientes_del_tatuador(tatuador_id: str, _: dict = Depends(requiere_rol("admin"))):
    """Citas activas y futuras de un tatuador, para que el administrador las reasigne."""
    tatuador_id = _id_valido(tatuador_id, "El tatuador no existe.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            SELECT_CITA + " WHERE c.tatuador_id = %s AND LOWER(c.estado) IN %s AND c.fecha_cita > %s ORDER BY c.fecha_cita;",
            (tatuador_id, ESTADOS_ACTIVOS, ahora_estudio()),
        )
        citas = [_cita(f) for f in cursor.fetchall()]
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "total": len(citas), "citas": citas}


@router.patch("/{cita_id}/tatuador")
@router.patch("/{cita_id}/reasignar", include_in_schema=False)  # ruta anterior
def reasignar_cita(cita_id: str, peticion: PeticionReasignarCita, _: dict = Depends(requiere_rol("admin"))):
    """
    El administrador pasa una cita activa y futura a otro tatuador activo, si tiene libre ese horario.
    Conserva fecha y precio; queda 'pendiente' para que el nuevo tatuador la confirme.
    """
    cita_id = _id_valido(cita_id, "La cita no existe.")
    nuevo_id = _id_valido(peticion.tatuador_id, "El tatuador seleccionado no existe.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "SELECT rol, activo, email_verificado, nombre FROM usuarios WHERE id = %s;", (nuevo_id,)
        )
        nuevo = cursor.fetchone()
        if not nuevo or nuevo["rol"] != "tatuador":
            raise HTTPException(status_code=404, detail="El tatuador seleccionado no existe.")
        if not (nuevo["activo"] and nuevo["email_verificado"]):
            raise HTTPException(status_code=409, detail=f"{nuevo['nombre']} no está activo. Elige otro tatuador.")

        _bloquear_agenda(cursor, nuevo_id)
        cursor.execute("SELECT tatuador_id, fecha_cita, horas_duracion, estado FROM citas WHERE id = %s FOR UPDATE;", (cita_id,))
        cita = cursor.fetchone()
        if not cita:
            raise HTTPException(status_code=404, detail="La cita no existe.")
        if str(cita["tatuador_id"]) == nuevo_id:
            raise HTTPException(status_code=409, detail="La cita ya es de ese tatuador.")
        if str(cita["estado"]).lower() not in ESTADOS_ACTIVOS or a_hora_estudio(cita["fecha_cita"]) <= ahora_estudio():
            raise HTTPException(status_code=409, detail="Solo se reasignan citas activas que aún no pasan.")

        choque = _buscar_choque(cursor, nuevo_id, cita["fecha_cita"], cita["horas_duracion"])
        if choque:
            raise HTTPException(status_code=409, detail=f"{nuevo['nombre']} ya tiene una cita a esa hora. Elige otro tatuador.")

        cursor.execute("UPDATE citas SET tatuador_id = %s, estado = 'pendiente' WHERE id = %s;", (nuevo_id, cita_id))
        actualizada = _leer_cita(cursor, cita_id)
        conn.commit()
        return {"status": "success", "mensaje": f"Cita reasignada a {nuevo['nombre']}.", "cita": actualizada}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router.get("")
@router.get("/", include_in_schema=False)  # ruta anterior
def mis_citas(usuario: dict = Depends(usuario_actual)):
    """
    Citas de la sesión actual, en orden cronológico. Un cliente ve solo las suyas; un tatuador,
    solo las de su agenda.
    """
    columna = "c.tatuador_id" if usuario["rol"] == "tatuador" else "c.cliente_id"
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(SELECT_CITA + f" WHERE {columna} = %s ORDER BY c.fecha_cita ASC;", (usuario["id"],))
        citas = [_cita(f) for f in cursor.fetchall()]
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "total": len(citas), "citas": citas}


@router.get("/{cita_id}/comprobante")
def comprobante_de_cita(cita_id: str, usuario: dict = Depends(usuario_actual)):
    """
    Comprobante de la cita firmado digitalmente (Ed25519). Lo pueden pedir el cliente de la cita,
    su tatuador y el administrador. Cualquier cambio en el archivo invalida la firma.
    """
    cita_id = _id_valido(cita_id, "La cita no existe.")
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(SELECT_CITA + " WHERE c.id = %s;", (cita_id,))
        fila = cursor.fetchone()
    finally:
        cursor.close()
        conn.close()
    if not fila:
        raise HTTPException(status_code=404, detail="La cita no existe.")
    participa = usuario["id"] in (str(fila["cliente_id"]), str(fila["tatuador_id"]))
    if not participa and usuario["rol"] != "admin":
        raise HTTPException(status_code=404, detail="La cita no existe.")

    cita = _cita(fila)
    if not cita["datos_integros"]:
        raise HTTPException(status_code=409, detail="Los datos de esta cita no pasaron la verificación de integridad; no se puede emitir el comprobante.")
    datos = {
        "folio": cita["id"],
        "estudio": "InkBrain Tattoo Studio",
        "cliente": cita["cliente"],
        "tatuador": cita["artista"],
        "fecha": cita["fecha"],
        "hora": cita["hora"],
        "duracion_horas": cita["duracion_horas"],
        "estilo": cita["estilo"],
        "zona_cuerpo": cita["zona_cuerpo"],
        "tamano_cm": cita["tamano_cm"],
        "tinta": cita["color"],
        "cotizacion_mxn": cita["cotizacion"],
        "estado": cita["estado"],
        "imagen_sha256": cita["imagen_sha256"],
        "emitido_en": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
    }
    return firmar_comprobante(datos)


def cifrar_citas_existentes() -> int:
    """Cifra los datos de las citas guardadas antes del cifrado (en claro). Se puede correr varias veces."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "SELECT id, " + ", ".join(CAMPOS_CIFRADOS) + " FROM citas WHERE "
            + " OR ".join(f"({c} IS NOT NULL AND {c} NOT LIKE 'enc:%')" for c in CAMPOS_CIFRADOS)
            + " FOR UPDATE;"
        )
        filas = cursor.fetchall()
        for fila in filas:
            nuevos = {
                c: cifrar(fila[c], _contexto(c, fila["id"])) if fila[c] and not fila[c].startswith("enc:") else fila[c]
                for c in CAMPOS_CIFRADOS
            }
            imagen = fila["imagen_diseno"] if fila["imagen_diseno"] and not fila["imagen_diseno"].startswith("enc:") else None
            cursor.execute(
                "UPDATE citas SET " + ", ".join(f"{c} = %s" for c in CAMPOS_CIFRADOS)
                + ", imagen_sha256 = COALESCE(%s, imagen_sha256) WHERE id = %s;",
                (*nuevos.values(), huella(imagen), fila["id"]),
            )
        conn.commit()
        return len(filas)
    finally:
        cursor.close()
        conn.close()
