# routers/pagos.py
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from database import get_db_connection
from services.seguridad import requiere_rol, usuario_actual

router = APIRouter(
    prefix="/pagos",
    tags=["Módulo de Pagos y Facturación"],
    dependencies=[Depends(usuario_actual)],
)
# Los pagos son de una cita: se documentan como /citas/{cita_id}/pagos. /pagos/... son las rutas anteriores.
router_citas = APIRouter(
    prefix="/citas",
    tags=["Módulo de Pagos y Facturación"],
    dependencies=[Depends(usuario_actual)],
)


class PeticionPago(BaseModel):
    monto_total: float
    monto_anticipo: float
    estado_pago: str
    metodo_pago: str


class PeticionRegistrarPago(BaseModel):
    """Forma anterior (POST /pagos/registrar): el id de la cita venía en el cuerpo."""
    cita_id: str
    monto_total: float
    monto_anticipo: float
    estado_pago: str
    metodo_pago: str


def _cita_permitida(cursor, cita_id: str, usuario: dict, puede_cliente: bool) -> dict:
    """La cita, si la sesión participa en ella (tatuador asignado, su cliente si se permite, o el administrador)."""
    cursor.execute("SELECT id, cliente_id, tatuador_id FROM citas WHERE id::text = %s;", (cita_id,))
    cita = cursor.fetchone()
    if not cita:
        raise HTTPException(status_code=404, detail="La cita especificada no existe.")
    participa = (
        usuario["rol"] == "admin"
        or str(cita["tatuador_id"]) == usuario["id"]
        or (puede_cliente and str(cita["cliente_id"]) == usuario["id"])
    )
    if not participa:
        raise HTTPException(status_code=403, detail="No tienes acceso a los pagos de esta cita.")
    return cita


@router.post("/registrar", include_in_schema=False)  # ruta anterior
def registrar_pago(peticion: PeticionRegistrarPago, usuario: dict = Depends(requiere_rol("tatuador", "admin"))):
    """Lo registra el tatuador de la cita o el administrador. Al pagarse, la cita queda confirmada."""
    if peticion.monto_total <= 0:
        raise HTTPException(status_code=400, detail="El monto total del tatuaje debe ser mayor a cero.")
    if peticion.monto_anticipo < 0:
        raise HTTPException(status_code=400, detail="El monto del anticipo no puede ser un número negativo.")
    if peticion.monto_anticipo > peticion.monto_total:
        raise HTTPException(status_code=400, detail="El anticipo no puede ser mayor que el monto total.")

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cita = _cita_permitida(cursor, peticion.cita_id, usuario, puede_cliente=False)

        cursor.execute("SELECT id FROM pagos WHERE cita_id = %s;", (cita["id"],))
        if cursor.fetchone():
            raise HTTPException(
                status_code=400,
                detail="Ya existe un registro de pago/anticipo para esta cita. No se permiten duplicados.",
            )

        cursor.execute(
            """
            INSERT INTO pagos (cita_id, monto_total, monto_anticipo, estado_pago, metodo_pago)
            VALUES (%s, %s, %s, %s, %s) RETURNING id, fecha_pago;
            """,
            (cita["id"], peticion.monto_total, peticion.monto_anticipo, peticion.estado_pago, peticion.metodo_pago),
        )
        nuevo_pago = cursor.fetchone()
        cursor.execute("UPDATE citas SET estado = 'confirmada' WHERE id = %s;", (cita["id"],))
        conn.commit()

        return {
            "status": "success",
            "mensaje": "¡Pago registrado y cita confirmada exitosamente!",
            "detalle_pago": {
                "pago_id": nuevo_pago["id"],
                "cita_id": peticion.cita_id,
                "monto_total": peticion.monto_total,
                "monto_anticipo": peticion.monto_anticipo,
                "estado_pago": peticion.estado_pago,
                "metodo_pago": peticion.metodo_pago,
                "fecha_pago": nuevo_pago["fecha_pago"],
            },
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router_citas.post("/{cita_id}/pagos", status_code=201)
def registrar_pago_de_cita(cita_id: str, pago: PeticionPago, usuario: dict = Depends(requiere_rol("tatuador", "admin"))):
    """Lo registra el tatuador de la cita o el administrador. Al pagarse, la cita queda confirmada."""
    return registrar_pago(PeticionRegistrarPago(cita_id=cita_id, **pago.model_dump()), usuario)


@router_citas.get("/{cita_id}/pagos")
@router.get("/{cita_id}", include_in_schema=False)  # ruta anterior
def obtener_pagos_por_cita(cita_id: str, usuario: dict = Depends(usuario_actual)):
    """Historial de pagos de una cita: lo ven su cliente, su tatuador y el administrador."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cita = _cita_permitida(cursor, cita_id, usuario, puede_cliente=True)
        cursor.execute(
            """
            SELECT id, monto_total, monto_anticipo, estado_pago, metodo_pago, fecha_pago
            FROM pagos WHERE cita_id = %s ORDER BY fecha_pago DESC;
            """,
            (cita["id"],),
        )
        historial = cursor.fetchall()
    finally:
        cursor.close()
        conn.close()
    return {"status": "success", "total_registros": len(historial), "pagos": historial}
