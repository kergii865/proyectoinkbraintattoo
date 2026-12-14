import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, FloatingLabel, Form, Spinner } from 'react-bootstrap';
import { Droplet, KeyRound, MailCheck, ShieldCheck } from 'lucide-react';
import { API_URL, apiFetch, canjearGoogle, verificarCorreo } from '../lib/api';
import { pareceCorreo } from '../lib/validacion';
import ConfigurarMFA from '../components/ConfigurarMFA';

const SEGUNDOS_REENVIO = 60;

// Lee el enlace del correo (?verificar=<token> o ?invitacion=<token>) y lo quita de la barra de direcciones.
function enlaceDelCorreo() {
  const params = new URLSearchParams(window.location.search);
  const tipo = ['verificar', 'invitacion'].find((t) => params.get(t));
  if (!tipo) return { tipo: null, token: null };
  const token = params.get(tipo);
  params.delete(tipo);
  const resto = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${resto ? `?${resto}` : ''}${window.location.hash}`);
  return { tipo, token };
}

// Vuelta del inicio de sesión con Google: #google=<código de un solo uso> o ?google_error=<motivo>.
// Se quitan de la barra de direcciones en cuanto se leen (y se recuerdan un instante, por si React
// llama dos veces al inicializador en modo estricto).
let ultimaVuelta = null;
function vueltaDeGoogle() {
  if (ultimaVuelta) return ultimaVuelta;
  const fragmento = new URLSearchParams(window.location.hash.slice(1));
  const params = new URLSearchParams(window.location.search);
  const codigo = fragmento.get('google');
  const error = params.get('google_error');
  if (!codigo && !error) return { codigo: null, error: null };
  params.delete('google_error');
  const resto = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${resto ? `?${resto}` : ''}`);
  ultimaVuelta = { codigo, error };
  setTimeout(() => { ultimaVuelta = null; }, 0);
  return ultimaVuelta;
}

const ERRORES_GOOGLE = {
  cancelado: 'Cancelaste el inicio de sesión con Google.',
  cuenta_de_baja: 'Tu cuenta fue dada de baja. Si crees que es un error, contacta al estudio.',
  otra_cuenta_google: 'Ese correo ya está vinculado a otra cuenta de Google.',
  no_configurado: 'El inicio de sesión con Google no está disponible por ahora.',
};
const ERROR_GOOGLE_GENERICO = 'No se pudo iniciar sesión con Google. Inténtalo de nuevo.';

function LogoGoogle() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

const MODO_INICIAL = { verificar: 'verificando', invitacion: 'invitacion' };

// Pantalla única antes de entrar a la app: iniciar sesión, crear cuenta de cliente, confirmar el correo
// y activar una cuenta creada por el estudio (tatuador o administrador) con su invitación.
// Nadie ve el estudio ni la agenda hasta que su correo está confirmado. Con verificación en dos pasos,
// después de la contraseña se pide el código de la app autenticadora; el administrador debe activarla.
export default function PantallaAcceso({ onSesion }) {
  const [enlace] = useState(enlaceDelCorreo);
  const [google] = useState(vueltaDeGoogle);
  const [conGoogle, setConGoogle] = useState(false);
  const tokenEnlace = enlace.tipo === 'verificar' ? enlace.token : null;
  const [modo, setModo] = useState(google.codigo ? 'verificando' : MODO_INICIAL[enlace.tipo] || 'login'); // login | registro | revisa-correo | verificando | invitacion | mfa | configurar-mfa
  const [desafio, setDesafio] = useState(null);
  const [codigoMFA, setCodigoMFA] = useState('');
  const [usarRespaldo, setUsarRespaldo] = useState(false);
  const [form, setForm] = useState({ nombre: '', email: '', contrasena: '', confirmacion: '' });
  const [error, setError] = useState(google.error ? ERRORES_GOOGLE[google.error] || ERROR_GOOGLE_GENERICO : null);
  const [aviso, setAviso] = useState(null);
  const [enviando, setEnviando] = useState(false);
  const [espera, setEspera] = useState(0);

  const set = (campo) => (e) => setForm({ ...form, [campo]: e.target.value });
  const cambiarModo = (nuevo) => { setModo(nuevo); setError(null); setAviso(null); };

  // La API responde con la sesión, o con un desafío si falta el segundo factor
  const recibirAcceso = useCallback((r, mensaje) => {
    if (r.mfa_requerido || r.configurar_mfa) {
      setDesafio({ token: r.desafio, usuario: r.usuario, mensaje });
      setCodigoMFA('');
      setUsarRespaldo(false);
      setError(null);
      setModo(r.mfa_requerido ? 'mfa' : 'configurar-mfa');
      return;
    }
    onSesion(r, mensaje);
  }, [onSesion]);

  // Confirmación desde el enlace del correo
  useEffect(() => {
    if (!tokenEnlace) return;
    let vigente = true;
    verificarCorreo(tokenEnlace)
      .then((r) => { if (vigente) recibirAcceso(r, r.mensaje); })
      .catch((e) => {
        if (!vigente) return;
        setModo('login');
        setError(e.message);
      });
    return () => { vigente = false; };
  }, [tokenEnlace, recibirAcceso]);

  // ¿El estudio configuró el inicio de sesión con Google?
  useEffect(() => {
    let vigente = true;
    apiFetch('/auth/google/disponible')
      .then((r) => { if (vigente) setConGoogle(Boolean(r.disponible)); })
      .catch(() => {});
    return () => { vigente = false; };
  }, []);

  // Vuelta de Google con el código de un solo uso
  useEffect(() => {
    if (!google.codigo) return;
    let vigente = true;
    canjearGoogle(google.codigo)
      .then((r) => { if (vigente) recibirAcceso(r); })
      .catch((e) => {
        if (!vigente) return;
        setModo('login');
        setError(e.message);
      });
    return () => { vigente = false; };
  }, [google.codigo, recibirAcceso]);

  // Cuenta regresiva para volver a pedir el enlace
  useEffect(() => {
    if (espera <= 0) return undefined;
    const id = setTimeout(() => setEspera((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [espera]);

  const enviar = async (accion) => {
    setEnviando(true);
    setError(null);
    setAviso(null);
    try {
      await accion();
    } catch (e) {
      setError(e.message);
    } finally {
      setEnviando(false);
    }
  };

  const validarCorreo = () => {
    if (!pareceCorreo(form.email)) {
      setError('Escribe un correo válido, por ejemplo nombre@gmail.com.');
      return false;
    }
    return true;
  };

  const handleLogin = (e) => {
    e.preventDefault();
    if (!validarCorreo()) return;
    enviar(async () => {
      try {
        const r = await apiFetch('/usuarios/login', { method: 'POST', body: { email: form.email, contrasena: form.contrasena } });
        setForm((f) => ({ ...f, contrasena: '' }));
        recibirAcceso(r);
      } catch (err) {
        if (err.status === 403 && err.codigo !== 'cuenta_de_baja') {
          setModo('revisa-correo');
          setAviso('Tu correo todavía no está confirmado. Abre el enlace que te enviamos o pide uno nuevo.');
          return;
        }
        throw err;
      }
    });
  };

  const handleRegistro = (e) => {
    e.preventDefault();
    if (!validarCorreo()) return;
    enviar(async () => {
      const { nombre, email, contrasena } = form;
      const r = await apiFetch('/usuarios', { method: 'POST', body: { nombre, email, contrasena } });
      setForm((f) => ({ ...f, email: r.email, contrasena: '' }));
      setModo('revisa-correo');
      setEspera(SEGUNDOS_REENVIO);
    });
  };

  const handleReenviar = () => enviar(async () => {
    const r = await apiFetch('/usuarios/reenviar-verificacion', { method: 'POST', body: { email: form.email } });
    setAviso(r.mensaje);
    setEspera(SEGUNDOS_REENVIO);
  });

  const handleInvitacion = (e) => {
    e.preventDefault();
    if (form.contrasena !== form.confirmacion) {
      setError('Las contraseñas no coinciden.');
      return;
    }
    enviar(async () => {
      const sesion = await apiFetch('/usuarios/aceptar-invitacion', {
        method: 'POST',
        body: { token: enlace.token, contrasena: form.contrasena },
      });
      recibirAcceso(sesion, sesion.mensaje);
    });
  };

  const handleCodigoMFA = (e) => {
    e.preventDefault();
    enviar(async () => {
      try {
        const sesion = await apiFetch('/usuarios/login/mfa', { method: 'POST', body: { desafio: desafio.token, codigo: codigoMFA } });
        onSesion(sesion, sesion.mensaje || desafio.mensaje);
      } catch (err) {
        setCodigoMFA('');
        if (err.status === 401 && /Vuelve a iniciar sesión/.test(err.message)) {
          setDesafio(null);
          setModo('login');
        }
        throw err;
      }
    });
  };

  const esRegistro = modo === 'registro';

  return (
    <main id="contenido" className="acceso">
      <div className="acceso-marca">
        <span className="brand-mark"><Droplet size={22} strokeWidth={2.5} aria-hidden="true" /></span>
        <span className="brand-name">InkBrain</span>
      </div>

      <Card className="acceso-tarjeta">
        <Card.Body className="p-4 p-sm-5">
          {modo === 'verificando' && (
            <div className="text-center d-grid gap-3 py-4" role="status" aria-live="polite">
              <Spinner animation="border" className="mx-auto" aria-hidden="true" />
              <span className="t-headline">{google.codigo ? 'Entrando con Google…' : 'Confirmando tu correo…'}</span>
            </div>
          )}

          {modo === 'mfa' && desafio && (
            <>
              <span className="empty-state-icon mb-3"><ShieldCheck size={26} aria-hidden="true" /></span>
              <h1 className="t-title-2 mb-1">Verificación en dos pasos</h1>
              <p className="text-label-2 t-subhead mb-4">
                {usarRespaldo
                  ? 'Escribe uno de tus códigos de respaldo. Cada uno sirve una sola vez.'
                  : `Escribe el código de 6 dígitos de tu app autenticadora para ${desafio.usuario.email}.`}
              </p>
              {error && <Alert variant="danger" className="t-subhead">{error}</Alert>}
              <Form onSubmit={handleCodigoMFA} className="d-grid gap-3" noValidate>
                <FloatingLabel controlId="mfa-codigo" label={usarRespaldo ? 'Código de respaldo' : 'Código de 6 dígitos'}>
                  <Form.Control
                    autoFocus
                    inputMode={usarRespaldo ? 'text' : 'numeric'}
                    autoComplete="one-time-code"
                    maxLength={usarRespaldo ? 9 : 6}
                    placeholder="Código"
                    value={codigoMFA}
                    onChange={(e) => setCodigoMFA(usarRespaldo ? e.target.value.toUpperCase() : e.target.value.replace(/\D/g, ''))}
                  />
                </FloatingLabel>
                <Button type="submit" variant="primary" size="lg" className="w-100" disabled={enviando || codigoMFA.length < (usarRespaldo ? 8 : 6)}>
                  {enviando && <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />}
                  Verificar
                </Button>
              </Form>
              <div className="d-grid gap-1 mt-3">
                <Button variant="link" className="t-subhead" onClick={() => { setUsarRespaldo((v) => !v); setCodigoMFA(''); setError(null); }}>
                  {usarRespaldo ? 'Usar el código de la app' : '¿Perdiste el teléfono? Usa un código de respaldo'}
                </Button>
                <Button variant="link" className="t-subhead text-label-2" onClick={() => { setDesafio(null); cambiarModo('login'); }}>
                  Cancelar
                </Button>
              </div>
            </>
          )}

          {modo === 'configurar-mfa' && desafio && (
            <>
              <span className="empty-state-icon mb-3"><ShieldCheck size={26} aria-hidden="true" /></span>
              <h1 className="t-title-2 mb-1">Activa la verificación en dos pasos</h1>
              <p className="text-label-2 t-subhead mb-4">
                Por seguridad, la cuenta del administrador necesita un segundo factor además de la contraseña.
              </p>
              <ConfigurarMFA token={desafio.token} onListo={(r) => onSesion(r, r.mensaje)} />
              <Button variant="link" className="t-subhead text-label-2 mt-3 w-100" onClick={() => { setDesafio(null); cambiarModo('login'); }}>
                Cancelar
              </Button>
            </>
          )}

          {modo === 'invitacion' && (
            <>
              <span className="empty-state-icon mb-3"><KeyRound size={26} aria-hidden="true" /></span>
              <h1 className="t-title-2 mb-1">Activa tu cuenta</h1>
              <p className="text-label-2 t-subhead mb-4">
                El estudio te dio de alta. Elige una contraseña para entrar.
              </p>
              {error && <Alert variant="danger" className="t-subhead">{error}</Alert>}
              <Form onSubmit={handleInvitacion} className="d-grid gap-3" noValidate>
                <div>
                  <FloatingLabel controlId="invitacion-contrasena" label="Contraseña nueva">
                    <Form.Control
                      type="password"
                      required
                      minLength={8}
                      autoComplete="new-password"
                      placeholder="Contraseña nueva"
                      value={form.contrasena}
                      onChange={set('contrasena')}
                      aria-describedby="invitacion-ayuda"
                    />
                  </FloatingLabel>
                  <Form.Text id="invitacion-ayuda" className="t-footnote">Mínimo 8 caracteres, con letras y números.</Form.Text>
                </div>
                <FloatingLabel controlId="invitacion-confirmacion" label="Repite la contraseña">
                  <Form.Control
                    type="password"
                    required
                    autoComplete="new-password"
                    placeholder="Repite la contraseña"
                    value={form.confirmacion}
                    onChange={set('confirmacion')}
                  />
                </FloatingLabel>
                <Button type="submit" variant="primary" size="lg" className="w-100 mt-2" disabled={enviando}>
                  {enviando && <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />}
                  Activar mi cuenta
                </Button>
              </Form>
              <p className="text-center t-subhead text-label-2 mt-4 mb-0">
                ¿Ya la activaste?{' '}
                <Button variant="link" className="p-0 align-baseline t-subhead fw-semibold" onClick={() => cambiarModo('login')}>
                  Inicia sesión
                </Button>
              </p>
            </>
          )}

          {modo === 'revisa-correo' && (
            <div className="text-center d-grid gap-3">
              <span className="empty-state-icon mx-auto"><MailCheck size={28} aria-hidden="true" /></span>
              <h1 className="t-title-2 mb-0">Revisa tu correo</h1>
              <p className="text-label-2 mb-0">
                Enviamos un enlace de confirmación a <strong className="text-body">{form.email}</strong>.
                Ábrelo para activar tu cuenta. Si no lo ves, revisa la carpeta de spam.
              </p>
              {aviso && <Alert variant="info" className="mb-0 text-start t-subhead" role="status">{aviso}</Alert>}
              {error && <Alert variant="danger" className="mb-0 text-start t-subhead">{error}</Alert>}
              <Button variant="fill" onClick={handleReenviar} disabled={enviando || espera > 0}>
                {espera > 0 ? `Reenviar enlace en ${espera} s` : 'Reenviar enlace'}
              </Button>
              <Button variant="link" onClick={() => cambiarModo('login')}>Volver a iniciar sesión</Button>
            </div>
          )}

          {(modo === 'login' || esRegistro) && (
            <>
              <h1 className="t-title-2 mb-1">{esRegistro ? 'Crea tu cuenta' : 'Inicia sesión'}</h1>
              <p className="text-label-2 t-subhead mb-4">
                {esRegistro
                  ? 'Te enviaremos un enlace para confirmar tu correo.'
                  : 'Entra para diseñar tu tatuaje y agendar tu cita.'}
                {esRegistro && ' ¿Eres tatuador? El estudio te da de alta y te llega una invitación.'}
              </p>

              {error && <Alert variant="danger" className="t-subhead">{error}</Alert>}

              <Form onSubmit={esRegistro ? handleRegistro : handleLogin} className="d-grid gap-3" noValidate>
                {esRegistro && (
                  <FloatingLabel controlId="acceso-nombre" label="Nombre completo">
                    <Form.Control required minLength={2} autoComplete="name" placeholder="Nombre completo" value={form.nombre} onChange={set('nombre')} />
                  </FloatingLabel>
                )}
                <FloatingLabel controlId="acceso-email" label="Correo electrónico">
                  <Form.Control type="email" required autoComplete="email" inputMode="email" placeholder="Correo electrónico" value={form.email} onChange={set('email')} />
                </FloatingLabel>
                <div>
                  <FloatingLabel controlId="acceso-contrasena" label="Contraseña">
                    <Form.Control
                      type="password"
                      required
                      minLength={esRegistro ? 8 : undefined}
                      autoComplete={esRegistro ? 'new-password' : 'current-password'}
                      placeholder="Contraseña"
                      value={form.contrasena}
                      onChange={set('contrasena')}
                      aria-describedby={esRegistro ? 'acceso-contrasena-ayuda' : undefined}
                    />
                  </FloatingLabel>
                  {esRegistro && (
                    <Form.Text id="acceso-contrasena-ayuda" className="t-footnote">
                      Mínimo 8 caracteres, con letras y números.
                    </Form.Text>
                  )}
                </div>

                <Button type="submit" variant="primary" size="lg" className="w-100 mt-2" disabled={enviando}>
                  {enviando && <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />}
                  {esRegistro ? 'Crear cuenta' : 'Iniciar sesión'}
                </Button>
              </Form>

              {conGoogle && (
                <>
                  <div className="separador-o my-3" role="presentation"><span>o</span></div>
                  <Button
                    variant="fill"
                    size="lg"
                    className="w-100 d-inline-flex align-items-center justify-content-center gap-2 boton-google"
                    onClick={() => window.location.assign(`${API_URL}/auth/google/iniciar`)}
                  >
                    <LogoGoogle /> Continuar con Google
                  </Button>
                </>
              )}

              <p className="text-center t-subhead text-label-2 mt-4 mb-0">
                {esRegistro ? '¿Ya tienes cuenta?' : '¿Aún no tienes cuenta?'}{' '}
                <Button variant="link" className="p-0 align-baseline t-subhead fw-semibold" onClick={() => cambiarModo(esRegistro ? 'login' : 'registro')}>
                  {esRegistro ? 'Inicia sesión' : 'Crea una'}
                </Button>
              </p>
              {!esRegistro && (
                <p className="text-center t-footnote text-label-2 mt-2 mb-0">
                  ¿No te llegó el correo de confirmación?{' '}
                  <Button
                    variant="link"
                    className="p-0 align-baseline t-footnote"
                    onClick={() => { if (validarCorreo()) { cambiarModo('revisa-correo'); } }}
                  >
                    Reenviarlo
                  </Button>
                </p>
              )}
            </>
          )}
        </Card.Body>
      </Card>
      <a href="/privacidad" className="t-footnote text-label-2 mt-4">Política de privacidad</a>
    </main>
  );
}
