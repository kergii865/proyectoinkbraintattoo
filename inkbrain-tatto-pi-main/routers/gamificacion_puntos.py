# routers/gamificacion_puntos.py
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from database import get_db_connection
from services.seguridad import requiere_rol, usuario_actual

router = APIRouter(
    prefix="/gamificacion",
    tags=["Módulo de Gamificación y Puntos"],
    dependencies=[Depends(usuario_actual)],
)
# Los puntos son de un usuario: se documentan como /usuarios/{usuario_id}/puntos. /gamificacion/... son las rutas anteriores.
router_usuarios = APIRouter(
    prefix="/usuarios",
    tags=["Módulo de Gamificación y Puntos"],
    dependencies=[Depends(usuario_actual)],
)


class PeticionPuntos(BaseModel):
    puntos_a_sumar: int = Field(gt=0, description="Debe ser mayor a cero")


class PeticionSumarPuntos(BaseModel):
    """Forma anterior (POST /gamificacion/sumar): el id del usuario venía en el cuerpo."""
    usuario_id: str
    puntos_a_sumar: int = Field(gt=0, description="Debe ser mayor a cero")


def calcular_nivel(total_puntos: int) -> str:
    if total_puntos < 500:
        return "Bronce"
    if total_puntos < 1500:
        return "Plata"
    return "Oro"


@router_usuarios.post("/{usuario_id}/puntos")
def sumar_puntos(usuario_id: str, peticion: PeticionPuntos, admin: dict = Depends(requiere_rol("admin"))):
    """Suma puntos al usuario (solo el administrador) y recalcula su nivel."""
    return sumar_puntos_usuario(PeticionSumarPuntos(usuario_id=usuario_id, puntos_a_sumar=peticion.puntos_a_sumar), admin)


@router.post("/sumar", include_in_schema=False)  # ruta anterior
def sumar_puntos_usuario(peticion: PeticionSumarPuntos, _: dict = Depends(requiere_rol("admin"))):
    """Solo el administrador suma puntos: si no, cualquiera podría sumárselos a sí mismo."""
    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id FROM usuarios WHERE id::text = %s;", (peticion.usuario_id,))
        usuario = cursor.fetchone()
        if not usuario:
            raise HTTPException(status_code=404, detail="El usuario especificado no existe.")

        # Suma sobre el valor guardado en una sola sentencia, para no perder puntos si llegan dos a la vez
        cursor.execute(
            """
            INSERT INTO gamificacion_puntos (usuario_id, puntos_acumulados)
            VALUES (%s, %s)
            ON CONFLICT (usuario_id) DO UPDATE
                SET puntos_acumulados = gamificacion_puntos.puntos_acumulados + EXCLUDED.puntos_acumulados,
                    ultima_actualizacion = NOW()
            RETURNING puntos_acumulados, (xmax = 0) AS es_nuevo;
            """,
            (usuario["id"], peticion.puntos_a_sumar),
        )
        fila = cursor.fetchone()
        nivel = calcular_nivel(fila["puntos_acumulados"])
        cursor.execute(
            "UPDATE gamificacion_puntos SET nivel_actual = %s WHERE usuario_id = %s RETURNING ultima_actualizacion;",
            (nivel, usuario["id"]),
        )
        actualizado = cursor.fetchone()["ultima_actualizacion"]
        conn.commit()

        return {
            "status": "success",
            "mensaje": (
                "Primer registro de gamificación creado para este usuario."
                if fila["es_nuevo"] else "Puntos acumulados actualizados con éxito."
            ),
            "gamificacion": {
                "usuario_id": peticion.usuario_id,
                "puntos_totales": fila["puntos_acumulados"],
                "nivel_actual": nivel,
                "ultima_actualizacion": actualizado,
            },
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        cursor.close()
        conn.close()


@router_usuarios.get("/{usuario_id}/puntos")
@router.get("/usuario/{usuario_id}", include_in_schema=False)  # ruta anterior
def obtener_puntos_usuario(usuario_id: str, usuario: dict = Depends(usuario_actual)):
    """Puntos y nivel de un usuario: los ve él mismo o el administrador."""
    if usuario["rol"] != "admin" and usuario["id"] != usuario_id:
        raise HTTPException(status_code=403, detail="Solo puedes consultar tus propios puntos.")

    conn = get_db_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(
            """
            SELECT puntos_acumulados, nivel_actual, ultima_actualizacion
            FROM gamificacion_puntos WHERE usuario_id::text = %s;
            """,
            (usuario_id,),
        )
        resultado = cursor.fetchone()
    finally:
        cursor.close()
        conn.close()

    if not resultado:
        return {
            "status": "success",
            "mensaje": "El usuario aún no cuenta con puntos acumulados.",
            "gamificacion": {"puntos_acumulados": 0, "nivel_actual": "Bronce"},
        }
    return {"status": "success", "gamificacion": resultado}
