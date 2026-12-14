import { useEffect, useState } from 'react';
import { Alert, Button, Form, Modal, Spinner } from 'react-bootstrap';
import { apiFetch } from '../lib/api';
import { formatFecha } from '../lib/format';

// El administrador pasa las citas pendientes de un tatuador dado de baja a otros tatuadores activos.
// La API rechaza al tatuador elegido si ya tiene una cita a esa hora.
export default function ReasignarCitasModal({ tatuador, disponibles, onHide, onReasignada }) {
  const [citas, setCitas] = useState(null);
  const [error, setError] = useState(null);
  const [elegidos, setElegidos] = useState({});
  const [errores, setErrores] = useState({});
  const [enviando, setEnviando] = useState(null);

  useEffect(() => {
    let vigente = true;
    apiFetch(`/tatuadores/${tatuador.id}/citas-pendientes`)
      .then((r) => { if (vigente) setCitas(r.citas); })
      .catch((e) => { if (vigente) setError(e.message); });
    return () => { vigente = false; };
  }, [tatuador.id]);

  const reasignar = async (cita) => {
    setEnviando(cita.id);
    setErrores((prev) => ({ ...prev, [cita.id]: null }));
    try {
      const r = await apiFetch(`/citas/${cita.id}/tatuador`, {
        method: 'PATCH',
        body: { tatuador_id: elegidos[cita.id] },
      });
      setCitas((lista) => lista.filter((c) => c.id !== cita.id));
      onReasignada(r.mensaje);
    } catch (e) {
      setErrores((prev) => ({ ...prev, [cita.id]: e.message }));
    } finally {
      setEnviando(null);
    }
  };

  return (
    <Modal show onHide={onHide} centered size="lg" aria-labelledby="reasignar-titulo">
      <Modal.Header closeButton>
        <Modal.Title id="reasignar-titulo" className="t-title-3">Reasignar citas de {tatuador.nombre}</Modal.Title>
      </Modal.Header>
      <Modal.Body className="d-grid gap-3">
        {error && <Alert variant="danger" className="t-subhead mb-0">{error}</Alert>}
        {!citas && !error && (
          <div className="text-center py-4" role="status">
            <Spinner animation="border" aria-hidden="true" />
            <span className="visually-hidden">Cargando citas…</span>
          </div>
        )}
        {citas?.length === 0 && <p className="t-subhead text-label-2 mb-0">No le quedan citas pendientes.</p>}
        {citas?.length > 0 && disponibles.length === 0 && (
          <Alert variant="warning" className="t-subhead mb-0">No hay otros tatuadores activos. Da de alta o reactiva a uno primero.</Alert>
        )}
        {citas?.map((cita) => (
          <section key={cita.id} className="inset-group py-3 d-grid gap-2" aria-label={`Cita de ${cita.cliente}`}>
            <div className="d-flex flex-wrap justify-content-between gap-2">
              <span className="t-headline">{cita.cliente}</span>
              <span className="t-subhead text-label-2">
                {formatFecha(cita.fecha)} · {cita.hora} · {cita.duracion_horas} h
              </span>
            </div>
            <div className="d-flex flex-column flex-sm-row gap-2">
              <Form.Select
                aria-label={`Nuevo tatuador para la cita de ${cita.cliente}`}
                value={elegidos[cita.id] || ''}
                onChange={(e) => setElegidos((prev) => ({ ...prev, [cita.id]: e.target.value }))}
                disabled={disponibles.length === 0}
              >
                <option value="">Elige un tatuador…</option>
                {disponibles.map((t) => <option key={t.id} value={t.id}>{t.nombre}</option>)}
              </Form.Select>
              <Button
                variant="primary"
                className="flex-shrink-0"
                disabled={!elegidos[cita.id] || enviando === cita.id}
                onClick={() => reasignar(cita)}
              >
                Reasignar
              </Button>
            </div>
            {errores[cita.id] && <p className="t-footnote text-danger mb-0" role="alert">{errores[cita.id]}</p>}
          </section>
        ))}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="fill" onClick={onHide}>Cerrar</Button>
      </Modal.Footer>
    </Modal>
  );
}
