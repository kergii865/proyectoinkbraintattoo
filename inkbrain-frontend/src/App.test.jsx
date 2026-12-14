import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom';
import App from './App';
import { formatMXN, formatFecha } from './lib/format';
import { buscarChoque, esActiva, estimarDuracionHoras } from './lib/agenda';
import { calcularCotizacion } from './lib/cotizacion';
import { huellaSHA256 } from './lib/imagen';
import PoliticaPrivacidad from './views/PoliticaPrivacidad';

// Simula la API: cada ruta 'MÉTODO /ruta' responde [status, cuerpo]. Si ninguna coincide, se pregunta a
// `backend.manejar` (rutas con ids); si tampoco responde, falla como si no hubiera servidor.
// Simula las cookies del navegador: la sesión (HttpOnly, la app no la ve) y el token CSRF.
// En las respuestas simuladas, un campo "token" significa "el servidor puso la cookie de sesión":
// se guarda aquí y se quita del JSON, como pasa en la API real.
let cookieSesion = null;
const CSRF = 'csrf-de-prueba';
function ponerCookies(token) {
  cookieSesion = token;
  document.cookie = token ? `inkbrain_csrf=${CSRF}; path=/` : 'inkbrain_csrf=; max-age=0; path=/';
}

function simularApi(rutas = {}, backend = null) {
  global.fetch = vi.fn((url, opciones = {}) => {
    const metodo = opciones.method || 'GET';
    const ruta = new URL(url, 'http://localhost').pathname.replace(/^\/api/, '');
    const cuerpo = JSON.parse(opciones.body || 'null');
    // Lo que "ve" el servidor: la cabecera Authorization del desafío, o la cookie de sesión
    const opcionesServidor = opciones.headers?.Authorization || !cookieSesion
      ? opciones
      : { ...opciones, headers: { ...opciones.headers, Authorization: `Bearer ${cookieSesion}` } };
    if (metodo === 'POST' && ruta === '/usuarios/logout') ponerCookies(null);
    const respuesta = rutas[`${metodo} ${ruta}`];
    const resultado = respuesta
      ? (typeof respuesta === 'function' ? respuesta(cuerpo, opcionesServidor) : respuesta)
      : backend?.manejar(metodo, ruta, cuerpo, url, opcionesServidor);
    if (!resultado) return Promise.reject(new Error('sin backend'));
    const [status, original] = resultado;
    let datos = original;
    if (status < 400 && original?.token && original?.usuario) {
      const { token, ...resto } = original;
      ponerCookies(token);
      datos = { ...resto, csrf: CSRF };
    }
    return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(datos) });
  });
}

const USUARIOS = {
  cliente: { id: 'u-ana', nombre: 'Ana López', email: 'ana@gmail.com', rol: 'cliente' },
  otroCliente: { id: 'u-beto', nombre: 'Beto Ruiz', email: 'beto@gmail.com', rol: 'cliente' },
  tatuador: { id: 'u-vale', nombre: 'Vale Thorne', email: 'vale@gmail.com', rol: 'tatuador' },
  admin: { id: 'u-jefe', nombre: 'Jefe Estudio', email: 'jefe@gmail.com', rol: 'admin' },
};

// Tatuadores dados de alta por el administrador, como los devuelve GET /tatuadores
const TATUADORES_API = [
  { id: 'u-kae', nombre: 'Kae Vance', especialidad: null, tarifa_base: 1200, bio: null },
  { id: 'u-vale', nombre: 'Vale Thorne', especialidad: 'Fine line', tarifa_base: 900, bio: null },
];

// Backend de citas en memoria con las mismas reglas que routers/citas.py: cada sesión ve solo sus
// citas, los choques se rechazan con 409 y el precio y la duración los calcula "el servidor".
function backendCitas(iniciales = []) {
  const citas = iniciales.map((c) => ({ ...c }));
  const usuarioDe = (opciones) => USUARIOS[String(opciones.headers?.Authorization || '').replace('Bearer token-', '')];
  return {
    citas,
    peticiones: [],
    manejar(metodo, ruta, cuerpo, url, opciones) {
      this.peticiones.push({ metodo, ruta, cuerpo });
      const usuario = usuarioDe(opciones);
      if (!usuario) return [401, { detail: 'Inicia sesión para continuar.' }];

      if (metodo === 'GET' && ruta === '/citas') {
        const propias = citas.filter((c) => (usuario.rol === 'tatuador' ? c.tatuador_id : c.cliente_id) === usuario.id);
        return [200, { citas: propias.map((c) => ({ ...c })) }];
      }
      let m = /^\/tatuadores\/([^/]+)\/agenda$/.exec(ruta);
      if (metodo === 'GET' && m) {
        const fecha = new URL(url, 'http://localhost').searchParams.get('fecha');
        const ocupados = citas.filter((c) => c.tatuador_id === m[1] && esActiva(c) && c.fecha === fecha);
        return [200, { horarios_ocupados: ocupados.map((c) => ({ cita_id: c.id, fecha: c.fecha, hora: c.hora, duracion_horas: c.duracion_horas, estado: c.estado })) }];
      }
      if (metodo === 'POST' && ruta === '/citas') {
        const [fecha, hora] = cuerpo.fecha_cita.split(' ');
        const duracion_horas = estimarDuracionHoras(cuerpo.tamano_cm);
        if (buscarChoque(citas, { tatuador_id: cuerpo.tatuador_id, fecha, hora, duracion_horas })) {
          return [409, { detail: 'El tatuador ya tiene una cita en ese horario. Elige otra fecha u hora.' }];
        }
        const tatuador = TATUADORES_API.find((t) => t.id === cuerpo.tatuador_id);
        const cita = {
          id: `cita-${citas.length + 1}`, cliente_id: usuario.id, cliente: usuario.nombre,
          tatuador_id: tatuador.id, artista: tatuador.nombre, fecha, hora, duracion_horas,
          cotizacion: calcularCotizacion({ estilo: cuerpo.estilo, tamano: cuerpo.tamano_cm, color: cuerpo.color }, tatuador.tarifa_base),
          estado: 'pendiente', estilo: cuerpo.estilo, zona_cuerpo: cuerpo.zona_cuerpo, tamano_cm: cuerpo.tamano_cm,
          color: cuerpo.color, descripcion: cuerpo.descripcion, imagen_diseno: cuerpo.imagen_diseno,
          notas: cuerpo.notas_adicionales, motivo_reagenda: null,
        };
        citas.push(cita);
        return [201, { mensaje: 'Cita agendada. El tatuador ya puede verla en su agenda.', cita: { ...cita } }];
      }
      m = /^\/citas\/([^/]+)\/(estado|fecha)$/.exec(ruta);
      if (metodo === 'PATCH' && m) {
        const cita = citas.find((c) => c.id === m[1]);
        if (m[2] === 'estado') cita.estado = cuerpo.estado;
        if (m[2] === 'fecha') {
          [cita.fecha, cita.hora] = cuerpo.nueva_fecha.split(' ');
          cita.estado = 'reagendada';
          cita.motivo_reagenda = cuerpo.motivo;
        }
        return [200, { mensaje: 'ok', cita: { ...cita } }];
      }
      return null;
    },
  };
}

const citaDe = (cliente, tatuador, datos) => ({
  id: `cita-${cliente.id}-${datos.fecha}-${datos.hora}`, cliente_id: cliente.id, cliente: cliente.nombre,
  tatuador_id: tatuador.id, artista: tatuador.nombre, duracion_horas: 2.5, cotizacion: 3250, estado: 'pendiente',
  estilo: 'Blackwork', zona_cuerpo: 'Antebrazo', tamano_cm: 15, color: 'Blanco y Negro',
  descripcion: 'Rosa con espinas', imagen_diseno: 'https://example.com/rosa.png', notas: null, motivo_reagenda: null,
  ...datos,
});

// Deja una sesión guardada (como si ya hubiera iniciado sesión antes) y la API la acepta.
function conSesion(rol, rutas = {}, backend = backendCitas()) {
  const usuario = USUARIOS[rol];
  localStorage.setItem('inkbrain.sesion', JSON.stringify({ usuario }));
  ponerCookies(`token-${rol}`);
  simularApi({
    'GET /usuarios/yo': [200, { usuario }],
    'GET /tatuadores': [200, { tatuadores: TATUADORES_API }],
    ...rutas,
  }, backend);
  return backend;
}

afterEach(() => {
  localStorage.clear();
  ponerCookies(null);
  window.history.replaceState(null, '', '/');
});

describe('acceso: solo se entra con correo confirmado', () => {
  beforeEach(() => simularApi());

  it('sin sesión muestra solo la pantalla de acceso, no el estudio', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
    expect(screen.getByLabelText('Correo electrónico')).toBeInTheDocument();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Diseña tu tatuaje' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Secciones' })).not.toBeInTheDocument();
  });

  it('rechaza un correo mal escrito antes de enviarlo', () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Crea una' }));
    fireEvent.change(screen.getByLabelText('Nombre completo'), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'ana@gmail' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    expect(screen.getByText(/Escribe un correo válido/)).toBeInTheDocument();
    expect(global.fetch.mock.calls.filter(([url]) => String(url).includes('/usuarios/'))).toEqual([]);
  });

  it('muestra el error del servidor si el dominio del correo no existe', async () => {
    simularApi({ 'POST /usuarios': [400, { detail: 'El correo no es válido o su dominio no puede recibir mensajes.' }] });
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Crea una' }));
    fireEvent.change(screen.getByLabelText('Nombre completo'), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'ana@dominio-falso.xyz' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    expect(await screen.findByText(/dominio no puede recibir mensajes/)).toBeInTheDocument();
  });

  it('al registrarse pide revisar el correo y no deja entrar', async () => {
    const registro = vi.fn(() => [201, { email: 'ana@gmail.com', mensaje: 'Cuenta creada.' }]);
    simularApi({ 'POST /usuarios': registro });
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Crea una' }));
    expect(screen.queryByRole('radio', { name: /Tatuador/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Nombre completo'), { target: { value: 'Ana López' } });
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'Ana@Gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));

    expect(await screen.findByRole('heading', { name: 'Revisa tu correo' })).toBeInTheDocument();
    expect(screen.getByText('ana@gmail.com')).toBeInTheDocument();
    expect(registro).toHaveBeenCalledWith({ nombre: 'Ana López', email: 'Ana@Gmail.com', contrasena: 'clave1234' }, expect.anything());
    expect(screen.getByRole('button', { name: /Reenviar enlace en \d+ s/ })).toBeDisabled();
    expect(screen.queryByRole('heading', { name: 'Diseña tu tatuaje' })).not.toBeInTheDocument();
  });

  it('si el correo no está confirmado, el login no entra y ofrece reenviar el enlace', async () => {
    simularApi({
      'POST /usuarios/login': [403, { detail: 'Confirma tu correo para entrar.' }],
      'POST /usuarios/reenviar-verificacion': [200, { mensaje: 'Si ese correo tiene una cuenta pendiente de confirmar, te enviamos un enlace nuevo.' }],
    });
    render(<App />);
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'ana@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));

    expect(await screen.findByRole('heading', { name: 'Revisa tu correo' })).toBeInTheDocument();
    expect(screen.getByText(/todavía no está confirmado/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reenviar enlace' }));
    expect(await screen.findByText(/te enviamos un enlace nuevo/)).toBeInTheDocument();
  });

  it('una cuenta dada de baja no entra ni se confunde con correo sin confirmar', async () => {
    simularApi({
      'POST /usuarios/login': [403, { detail: { codigo: 'cuenta_de_baja', mensaje: 'Tu cuenta fue dada de baja.' } }],
    });
    render(<App />);
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'vale@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));
    expect(await screen.findByText('Tu cuenta fue dada de baja.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Revisa tu correo' })).not.toBeInTheDocument();
  });

  it('el tatuador invitado elige su contraseña con el enlace y entra a su agenda', async () => {
    const aceptar = vi.fn(() => [200, { token: 't-vale', usuario: USUARIOS.tatuador, mensaje: '¡Listo! Tu cuenta ya está activa.' }]);
    simularApi({ 'POST /usuarios/aceptar-invitacion': aceptar, 'GET /usuarios/yo': [200, { usuario: USUARIOS.tatuador }] });
    window.history.replaceState(null, '', '/?invitacion=token-invitacion-123456789');
    render(<App />);

    expect(screen.getByRole('heading', { name: 'Activa tu cuenta' })).toBeInTheDocument();
    expect(window.location.search).toBe('');
    fireEvent.change(screen.getByLabelText('Contraseña nueva'), { target: { value: 'clave1234' } });
    fireEvent.change(screen.getByLabelText('Repite la contraseña'), { target: { value: 'clave9999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activar mi cuenta' }));
    expect(screen.getByText('Las contraseñas no coinciden.')).toBeInTheDocument();
    expect(aceptar).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Repite la contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activar mi cuenta' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Agenda' })).toBeInTheDocument();
    expect(aceptar.mock.calls[0][0]).toEqual({ token: 'token-invitacion-123456789', contrasena: 'clave1234' });
  });

  it('el enlace del correo confirma la cuenta y entra a la app', async () => {
    const verificar = vi.fn(() => [200, { token: 't-nuevo', usuario: USUARIOS.cliente, mensaje: '¡Correo confirmado! Tu cuenta ya está activa.' }]);
    simularApi({ 'POST /usuarios/verificar': verificar, 'GET /usuarios/yo': [200, { usuario: USUARIOS.cliente }] });
    window.history.replaceState(null, '', '/?verificar=token-del-correo-123456789');
    render(<App />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Diseña tu tatuaje' })).toBeInTheDocument();
    expect(verificar).toHaveBeenCalledTimes(1);
    expect(verificar.mock.calls[0][0]).toEqual({ token: 'token-del-correo-123456789' });
    expect(window.location.search).toBe('');
    // El token de sesión ya no se guarda en localStorage (va en la cookie HttpOnly)
    expect(JSON.parse(localStorage.getItem('inkbrain.sesion'))).toEqual({ usuario: USUARIOS.cliente });
    expect(cookieSesion).toBe('t-nuevo');
  });

  it('un enlace vencido muestra el error y deja pedir otro', async () => {
    simularApi({ 'POST /usuarios/verificar': [400, { detail: 'El enlace no es válido o ya venció.' }] });
    window.history.replaceState(null, '', '/?verificar=token-vencido-123456789012');
    render(<App />);
    expect(await screen.findByText('El enlace no es válido o ya venció.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
  });

  it('tras demasiados intentos, muestra cuánto esperar y no entra', async () => {
    simularApi({
      'POST /usuarios/login': [429, { detail: { codigo: 'demasiados_intentos', mensaje: 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.' } }],
    });
    render(<App />);
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'ana@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));
    expect(await screen.findByText('Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Revisa tu correo' })).not.toBeInTheDocument();
  });

  it('inicia sesión con correo confirmado y entra según su rol', async () => {
    const login = vi.fn(() => [200, { token: 't', usuario: USUARIOS.tatuador }]);
    simularApi({ 'POST /usuarios/login': login, 'GET /usuarios/yo': [200, { usuario: USUARIOS.tatuador }] });
    render(<App />);
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'vale@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Agenda' })).toBeInTheDocument();
  });

  it('si la sesión guardada ya no es válida, vuelve a la pantalla de acceso', async () => {
    conSesion('cliente', { 'GET /usuarios/yo': [401, { detail: 'Inicia sesión para continuar.' }] });
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();
  });

  it('una sesión vieja con el token en localStorage ya no se usa: la sesión es la cookie', async () => {
    localStorage.setItem('inkbrain.sesion', JSON.stringify({ token: 'token-viejo', usuario: USUARIOS.cliente }));
    simularApi({ 'GET /usuarios/yo': [401, { detail: 'Inicia sesión para continuar.' }] });
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
    expect(global.fetch.mock.calls.every(([, o]) => !o?.headers?.Authorization)).toBe(true);
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();
  });

  it('cerrar sesión regresa a la pantalla de acceso', async () => {
    conSesion('cliente');
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /Cuenta de Ana López/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Cerrar sesión/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
    // La cookie HttpOnly solo la puede borrar el servidor: se le pide con POST /usuarios/logout
    const logout = global.fetch.mock.calls.find(([u]) => u === '/api/usuarios/logout');
    expect(logout[1].method).toBe('POST');
    expect(logout[1].headers['X-CSRF-Token']).toBe('csrf-de-prueba');
    expect(cookieSesion).toBeNull();
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();
  });
});

describe('App con sesión de cliente', () => {
  beforeEach(() => conSesion('cliente'));

  it('muestra el estudio con la cotización del tatuador elegido', async () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Diseña tu tatuaje' })).toBeInTheDocument();
    // Primero de la lista: Kae Vance. Blackwork, 15 cm, blanco y negro -> 1200 + 15*155.25 = 3528.75 -> 3550
    expect(await screen.findByRole('radio', { name: /Kae Vance/ })).toBeChecked();
    expect(screen.getAllByText('$3,550').length).toBeGreaterThan(0);
    // Vale Thorne -> 900 + 2328.75 = 3228.75 -> 3250
    fireEvent.click(screen.getByRole('radio', { name: /Vale Thorne/ }));
    expect(screen.getAllByText('$3,250').length).toBeGreaterThan(0);
  });

  it('solo ofrece los tatuadores que dio de alta el administrador', async () => {
    render(<App />);
    const radios = await screen.findAllByRole('radio', { name: /Tarifa base/ });
    expect(radios.map((r) => r.labels[0].textContent)).toEqual([
      expect.stringContaining('Kae Vance'),
      expect.stringContaining('Vale Thorne'),
    ]);
    expect(screen.queryByText('Kaelen Vance')).not.toBeInTheDocument();
    expect(screen.queryByText('Sora Takahashi')).not.toBeInTheDocument();
    // La sesión va en la cookie HttpOnly: la app no manda el token, solo pide /api del mismo origen
    const [url, opciones] = global.fetch.mock.calls.find(([u]) => u.endsWith('/tatuadores'));
    expect(url).toBe('/api/tatuadores');
    expect(opciones.credentials).toBe('same-origin');
    expect(opciones.headers.Authorization).toBeUndefined();
  });

  it('sin tatuadores dados de alta no deja agendar', async () => {
    conSesion('cliente', { 'GET /tatuadores': [200, { tatuadores: [] }] });
    render(<App />);
    expect(await screen.findByText(/no hay tatuadores disponibles/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Agendar cita/ })).toBeDisabled();
    const tabBar = screen.getAllByRole('navigation', { name: 'Secciones' })[1];
    fireEvent.click(within(tabBar).getByRole('button', { name: /Agendar/ }));
    expect(screen.getByRole('heading', { name: 'No hay tatuadores disponibles' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirmar cita' })).not.toBeInTheDocument();
  });

  it('"Mis citas" muestra las citas guardadas en la API, no datos de ejemplo', async () => {
    const vale = TATUADORES_API[1];
    conSesion('cliente', {}, backendCitas([citaDe(USUARIOS.cliente, vale, { fecha: '2030-01-10', hora: '14:00' })]));
    render(<App />);
    const tabBar = screen.getAllByRole('navigation', { name: 'Secciones' })[1];
    fireEvent.click(within(tabBar).getByRole('button', { name: /Mis citas/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Mis citas' })).toBeInTheDocument();
    expect(await screen.findByText('Vale Thorne')).toBeInTheDocument();
    expect(screen.getByText('1 cita agendada')).toBeInTheDocument();
    expect(screen.queryByText(/Valeria Thorne|Mateo Silva/)).not.toBeInTheDocument();
  });
});

describe('citas: conectadas a la API', () => {
  const kae = TATUADORES_API[0];
  const tabBar = () => screen.getAllByRole('navigation', { name: 'Secciones' })[1];
  const irA = (nombre) => fireEvent.click(within(tabBar()).getByRole('button', { name: new RegExp(nombre) }));
  const elegirFecha = (fecha) => fireEvent.change(screen.getByLabelText('Fecha'), { target: { value: fecha } });
  const horario = (hora) => screen.getByRole('radio', { name: new RegExp(`^${hora}`) });
  const esperarAgenda = () => waitFor(() => expect(screen.queryByText(/Revisando la agenda/)).not.toBeInTheDocument());

  it('tacha los horarios que otros clientes ya tomaron con ese tatuador', async () => {
    // Beto ya tiene a Kae el 10 de enero a las 16:30 (2.5 h)
    conSesion('cliente', {}, backendCitas([citaDe(USUARIOS.otroCliente, kae, { fecha: '2030-01-10', hora: '16:30' })]));
    render(<App />);
    await screen.findByRole('radio', { name: /Kae Vance/ });
    irA('Agendar');
    expect(screen.getByText(/con Kae Vance/)).toBeInTheDocument();
    expect(screen.queryByText(/Anticipo/)).not.toBeInTheDocument();
    expect(horario('14:00')).toBeDisabled(); // sin fecha

    elegirFecha('2030-01-10');
    await esperarAgenda();
    expect(horario('16:30')).toBeDisabled();
    expect(horario('18:30')).toBeDisabled(); // empezaría antes de que Kae termine (19:00)
    expect(horario('14:00')).toBeEnabled();
    // Los datos de la cita de Beto no se muestran al cliente
    expect(screen.queryByText('Beto Ruiz')).not.toBeInTheDocument();
  });

  it('agenda en la API, la cita aparece en "Mis citas" y al cancelarla el horario se libera', async () => {
    const backend = conSesion('cliente');
    render(<App />);
    await screen.findByRole('radio', { name: /Kae Vance/ });
    irA('Agendar');
    elegirFecha('2030-01-10');
    await esperarAgenda();
    fireEvent.change(screen.getByLabelText(/Notas para el tatuador/), { target: { value: 'Alergia al látex' } });
    fireEvent.click(horario('14:00'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cita' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Mis citas' })).toBeInTheDocument();
    const peticion = backend.peticiones.find((p) => p.metodo === 'POST' && p.ruta === '/citas');
    expect(peticion.cuerpo).toEqual({
      tatuador_id: 'u-kae', fecha_cita: '2030-01-10 14:00', estilo: 'Blackwork', zona_cuerpo: 'Antebrazo',
      tamano_cm: 15, color: 'Blanco y Negro', descripcion: null, notas_adicionales: 'Alergia al látex', imagen_diseno: null,
      imagen_sha256: null,
    });
    expect(backend.citas).toHaveLength(1);
    expect(screen.getByText('Kae Vance')).toBeInTheDocument();
    expect(screen.getByText('Pendiente')).toBeInTheDocument();

    // El mismo horario ya aparece ocupado
    irA('Agendar');
    elegirFecha('2030-01-10');
    await esperarAgenda();
    expect(horario('14:00')).toBeDisabled();

    // Cancelar lo libera
    irA('Mis citas');
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar cita' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancelar cita' }));
    expect(await screen.findByText('Cancelada')).toBeInTheDocument();
    expect(backend.citas[0].estado).toBe('cancelada');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancelar cita' })).not.toBeInTheDocument());

    irA('Agendar');
    elegirFecha('2030-01-10');
    await esperarAgenda();
    expect(horario('14:00')).toBeEnabled();
  });

  it('si otro cliente toma el horario mientras tanto, avisa y lo tacha', async () => {
    const backend = conSesion('cliente');
    render(<App />);
    await screen.findByRole('radio', { name: /Kae Vance/ });
    irA('Agendar');
    elegirFecha('2030-01-10');
    await esperarAgenda();
    fireEvent.click(horario('14:00'));
    // Beto reserva antes de que Ana confirme
    backend.citas.push(citaDe(USUARIOS.otroCliente, kae, { fecha: '2030-01-10', hora: '14:00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar cita' }));

    expect(await screen.findByText(/ya tiene una cita en ese horario/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Confirma tu cita' })).toBeInTheDocument();
    await waitFor(() => expect(horario('14:00')).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Confirmar cita' })).toBeDisabled();
  });

  it('una cita cancelada no ofrece cancelar otra vez', async () => {
    conSesion('cliente', {}, backendCitas([citaDe(USUARIOS.cliente, kae, { fecha: '2030-01-10', hora: '14:00', estado: 'cancelada' })]));
    render(<App />);
    irA('Mis citas');
    expect(await screen.findByText('Cancelada')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancelar cita' })).not.toBeInTheDocument();
  });

  it('el tatuador ve su agenda real, confirma y reagenda en la API', async () => {
    const vale = { id: USUARIOS.tatuador.id, nombre: USUARIOS.tatuador.nombre };
    const backend = conSesion('tatuador', {}, backendCitas([
      citaDe(USUARIOS.cliente, vale, { fecha: '2030-03-05', hora: '14:00' }),
      citaDe(USUARIOS.otroCliente, kae, { fecha: '2030-03-05', hora: '11:00' }), // de otro tatuador
    ]));
    render(<App />);
    expect(await screen.findByText('Ana López')).toBeInTheDocument();
    expect(screen.queryByText('Beto Ruiz')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Confirmar/ }));
    expect(await screen.findByText('Confirmada')).toBeInTheDocument();
    expect(backend.peticiones.find((p) => p.ruta.endsWith('/estado')).cuerpo).toEqual({ estado: 'confirmada' });

    fireEvent.click(screen.getByRole('button', { name: /Reagendar/ }));
    const dialogo = await screen.findByRole('dialog', { name: 'Reagendar cita' });
    const guardar = within(dialogo).getByRole('button', { name: 'Guardar nueva fecha' });
    expect(guardar).toBeDisabled();
    fireEvent.change(within(dialogo).getByLabelText('Nueva fecha'), { target: { value: '2030-03-06' } });
    fireEvent.click(within(dialogo).getByRole('radio', { name: /^11:00/ }));
    fireEvent.change(within(dialogo).getByLabelText(/Motivo/), { target: { value: 'Ajuste de agenda' } });
    fireEvent.click(guardar);

    expect(await screen.findByText('Reagendada')).toBeInTheDocument();
    expect(screen.getByText('Motivo del cambio: Ajuste de agenda')).toBeInTheDocument();
    expect(backend.peticiones.find((p) => p.ruta.endsWith('/fecha')).cuerpo).toEqual({ nueva_fecha: '2030-03-06 11:00', motivo: 'Ajuste de agenda' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Sus "diseños" son los que adjuntaron sus clientes, no ejemplos
    fireEvent.click(within(tabBar()).getByRole('button', { name: /Diseños/ }));
    expect(screen.getByText('Rosa con espinas')).toBeInTheDocument();
    expect(screen.queryByText(/Mateo Silva|Camila Ortiz/)).not.toBeInTheDocument();
  });

  it('si la API rechaza el cambio, el modal sigue abierto y muestra el motivo', async () => {
    const vale = { id: USUARIOS.tatuador.id, nombre: USUARIOS.tatuador.nombre };
    const backend = backendCitas([citaDe(USUARIOS.cliente, vale, { fecha: '2030-03-05', hora: '14:00' })]);
    const manejar = backend.manejar.bind(backend);
    backend.manejar = (metodo, ruta, ...resto) => (ruta.endsWith('/fecha')
      ? [409, { detail: 'El tatuador ya tiene una cita en ese horario.' }]
      : manejar(metodo, ruta, ...resto));
    conSesion('tatuador', {}, backend);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Reagendar/ }));
    const dialogo = await screen.findByRole('dialog', { name: 'Reagendar cita' });
    fireEvent.change(within(dialogo).getByLabelText('Nueva fecha'), { target: { value: '2030-03-06' } });
    fireEvent.click(within(dialogo).getByRole('radio', { name: /^11:00/ }));
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Guardar nueva fecha' }));
    expect(await screen.findByText('El tatuador ya tiene una cita en ese horario.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Reagendar cita' })).toBeInTheDocument();
    expect(screen.getByText('Pendiente')).toBeInTheDocument();
  });
});

describe('tatuador: ve el diseño completo del cliente', () => {
  const vale = { id: USUARIOS.tatuador.id, nombre: USUARIOS.tatuador.nombre };
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';
  const tabBar = () => screen.getAllByRole('navigation', { name: 'Secciones' })[1];
  const descripcionLarga = 'Rosa con espinas que rodea el antebrazo, con una gota de rocío en el pétalo central y las espinas hacia la muñeca.';
  let descargas;

  beforeEach(() => {
    descargas = [];
    window.open = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:diseno');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { descargas.push(this.download); });
  });
  afterEach(() => vi.restoreAllMocks());

  it('abre el diseño desde la agenda con todos los datos y lo descarga', async () => {
    conSesion('tatuador', {}, backendCitas([citaDe(USUARIOS.cliente, vale, {
      fecha: '2030-03-05', hora: '14:00', imagen_diseno: PNG, color: 'Full Color',
      descripcion: descripcionLarga, notas: 'Soy alérgica al níquel',
    })]));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ver diseño' }));

    const dialogo = await screen.findByRole('dialog', { name: 'Diseño de Ana López' });
    expect(within(dialogo).getByRole('img', { name: /Diseño completo/ })).toHaveAttribute('src', PNG);
    expect(within(dialogo).getByText(descripcionLarga)).toBeInTheDocument();
    expect(within(dialogo).getByText('Soy alérgica al níquel')).toBeInTheDocument();
    expect(within(dialogo).getByText('A color')).toBeInTheDocument();
    expect(within(dialogo).getByText('15 cm')).toBeInTheDocument();

    fireEvent.click(within(dialogo).getByRole('button', { name: 'Tamaño real' }));
    expect(within(dialogo).getByRole('button', { name: 'Ajustar a la ventana' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(dialogo).getByRole('button', { name: 'Descargar' }));
    await waitFor(() => expect(descargas).toEqual(['diseno-ana-lopez-2030-03-05.png']));
    expect(window.open).not.toHaveBeenCalled();
  });

  it('muestra la huella SHA-256 de la imagen, o avisa si los datos no pasaron la verificación', async () => {
    const huella = 'a'.repeat(64);
    conSesion('tatuador', {}, backendCitas([
      citaDe(USUARIOS.cliente, vale, { id: 'c-ok', fecha: '2030-03-05', hora: '14:00', imagen_diseno: PNG, imagen_sha256: huella }),
    ]));
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ver diseño' }));
    let dialogo = await screen.findByRole('dialog', { name: 'Diseño de Ana López' });
    expect(within(dialogo).getByText(/Imagen verificada/)).toBeInTheDocument();
    expect(within(dialogo).getByTitle(huella)).toHaveTextContent('aaaaaaaaaaaaaaaa…');
    expect(within(dialogo).queryByRole('alert')).not.toBeInTheDocument();
    unmount();

    conSesion('tatuador', {}, backendCitas([
      citaDe(USUARIOS.cliente, vale, { id: 'c-mal', fecha: '2030-03-05', hora: '14:00', imagen_diseno: null, datos_integros: false }),
    ]));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ver diseño' }));
    dialogo = await screen.findByRole('dialog', { name: 'Diseño de Ana López' });
    expect(within(dialogo).getByRole('alert')).toHaveTextContent(/no pasó la verificación de integridad/);
    expect(within(dialogo).queryByText(/Imagen verificada/)).not.toBeInTheDocument();
  });

  it('desde la pestaña Diseños también se abre; una imagen externa se abre en otra pestaña para guardarla', async () => {
    conSesion('tatuador', {}, backendCitas([citaDe(USUARIOS.cliente, vale, { fecha: '2030-03-05', hora: '14:00' })]));
    render(<App />);
    await screen.findByRole('button', { name: 'Ver diseño' });
    fireEvent.click(within(tabBar()).getByRole('button', { name: /Diseños/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Ver diseño completo de Ana López' }));

    const dialogo = await screen.findByRole('dialog', { name: 'Diseño de Ana López' });
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Descargar' }));
    await waitFor(() => expect(window.open).toHaveBeenCalledWith('https://example.com/rosa.png', '_blank', 'noopener'));
    expect(descargas).toEqual([]);
  });
});

describe('política de privacidad', () => {
  it('es una página pública que explica qué datos se guardan y qué se recibe de Google', () => {
    render(<PoliticaPrivacidad />);
    expect(screen.getByRole('heading', { level: 1, name: 'Política de privacidad' })).toBeInTheDocument();
    for (const seccion of ['Qué datos guardamos', 'Para qué los usamos', 'Con quién se comparten', 'Cómo los protegemos', 'Cuánto tiempo y tus derechos']) {
      expect(screen.getByRole('heading', { level: 2, name: seccion })).toBeInTheDocument();
    }
    expect(screen.getByText(/No recibimos tu contraseña de Google/)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'inkbraintatto@gmail.com' })[0]).toHaveAttribute('href', 'mailto:inkbraintatto@gmail.com');
  });

  it('la pantalla de acceso la enlaza', () => {
    simularApi({});
    render(<App />);
    expect(screen.getByRole('link', { name: 'Política de privacidad' })).toHaveAttribute('href', '/privacidad');
  });
});

describe('inicio de sesión con Google (OpenID Connect)', () => {
  const original = window.location;
  let asignada;
  beforeEach(() => {
    asignada = null;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign: (url) => { asignada = url; } } });
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  });

  it('solo muestra el botón si el estudio configuró Google, y lleva al inicio del flujo en la API', async () => {
    simularApi({ 'GET /auth/google/disponible': [200, { disponible: false }] });
    const { unmount } = render(<App />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Continuar con Google/ })).not.toBeInTheDocument();
    unmount();

    simularApi({ 'GET /auth/google/disponible': [200, { disponible: true }] });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Continuar con Google/ }));
    expect(asignada).toMatch(/\/auth\/google\/iniciar$/);
  });

  it('a la vuelta canjea el código de un solo uso, lo quita de la URL y entra', async () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
    window.history.replaceState(null, '', '/#google=codigo-de-un-solo-uso-123');
    const canjear = vi.fn(() => [200, { token: 'token-cliente', usuario: USUARIOS.cliente }]);
    simularApi({
      'GET /auth/google/disponible': [200, { disponible: true }],
      'POST /auth/google/canjear': canjear,
      'GET /usuarios/yo': [200, { usuario: USUARIOS.cliente }],
      'GET /tatuadores': [200, { tatuadores: TATUADORES_API }],
    }, backendCitas());
    render(<App />);
    expect(window.location.hash).toBe('');
    expect(await screen.findByRole('heading', { level: 1, name: 'Diseña tu tatuaje' })).toBeInTheDocument();
    expect(canjear).toHaveBeenCalledTimes(1);
    expect(canjear.mock.calls[0][0]).toEqual({ codigo: 'codigo-de-un-solo-uso-123' });
  });

  it('con verificación en dos pasos, después de Google pide el código', async () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
    window.history.replaceState(null, '', '/#google=codigo-mfa-456789012345');
    simularApi({
      'GET /auth/google/disponible': [200, { disponible: true }],
      'POST /auth/google/canjear': [200, { mfa_requerido: true, desafio: 'd', usuario: { nombre: 'Jefe', email: 'jefe@gmail.com', rol: 'admin' } }],
    });
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Verificación en dos pasos' })).toBeInTheDocument();
  });

  it('si Google devuelve un error lo explica', async () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
    window.history.replaceState(null, '', '/?google_error=cuenta_de_baja');
    simularApi({ 'GET /auth/google/disponible': [200, { disponible: true }] });
    render(<App />);
    expect(screen.getByText(/Tu cuenta fue dada de baja/)).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });
});

describe('verificación en dos pasos (TOTP)', () => {
  const QR = 'data:image/svg+xml;base64,PHN2Zy8+';
  const entrar = () => {
    render(<App />);
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'ana@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar sesión' }));
  };

  it('con la contraseña correcta pide el código de la app y solo entonces entra', async () => {
    const usuario = { ...USUARIOS.cliente, mfa_activo: true };
    const segundoPaso = vi.fn((cuerpo) => (cuerpo.codigo === '123456'
      ? [200, { token: 'token-cliente', usuario }]
      : [401, { detail: 'El código no es correcto o ya se usó.' }]));
    simularApi({
      'POST /usuarios/login': [200, { mfa_requerido: true, desafio: 'desafio-1', usuario: { nombre: 'Ana López', email: 'ana@gmail.com', rol: 'cliente' } }],
      'POST /usuarios/login/mfa': segundoPaso,
      'GET /usuarios/yo': [200, { usuario }],
      'GET /tatuadores': [200, { tatuadores: TATUADORES_API }],
    }, backendCitas());
    entrar();
    expect(await screen.findByRole('heading', { level: 1, name: 'Verificación en dos pasos' })).toBeInTheDocument();
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();
    const codigo = screen.getByLabelText('Código de 6 dígitos');
    expect(codigo).toHaveAttribute('autocomplete', 'one-time-code');

    fireEvent.change(codigo, { target: { value: '999999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verificar' }));
    expect(await screen.findByText('El código no es correcto o ya se usó.')).toBeInTheDocument();
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();

    fireEvent.change(screen.getByLabelText('Código de 6 dígitos'), { target: { value: '12a3456' } });
    expect(screen.getByLabelText('Código de 6 dígitos')).toHaveValue('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Verificar' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Diseña tu tatuaje' })).toBeInTheDocument();
    expect(segundoPaso.mock.calls.at(-1)[0]).toEqual({ desafio: 'desafio-1', codigo: '123456' });
  });

  it('se puede entrar con un código de respaldo', async () => {
    const segundoPaso = vi.fn(() => [200, { token: 'token-cliente', usuario: USUARIOS.cliente, mensaje: 'Entraste con un código de respaldo. Te quedan 7.' }]);
    simularApi({
      'POST /usuarios/login': [200, { mfa_requerido: true, desafio: 'd', usuario: { nombre: 'Ana López', email: 'ana@gmail.com', rol: 'cliente' } }],
      'POST /usuarios/login/mfa': segundoPaso,
      'GET /usuarios/yo': [200, { usuario: USUARIOS.cliente }],
      'GET /tatuadores': [200, { tatuadores: TATUADORES_API }],
    }, backendCitas());
    entrar();
    fireEvent.click(await screen.findByRole('button', { name: /Usa un código de respaldo/ }));
    fireEvent.change(screen.getByLabelText('Código de respaldo'), { target: { value: 'abcd-efgh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verificar' }));
    expect(await screen.findByText(/Te quedan 7/)).toBeInTheDocument();
    expect(segundoPaso.mock.calls[0][0].codigo).toBe('ABCD-EFGH');
  });

  it('el administrador sin segundo factor debe activarlo antes de entrar', async () => {
    const admin = { ...USUARIOS.admin, mfa_activo: true };
    const activar = vi.fn(() => [200, { token: 'token-admin', usuario: admin, codigos_respaldo: ['AAAA-BBBB', 'CCCC-DDDD'], mensaje: 'Verificación en dos pasos activada.' }]);
    const configurar = vi.fn((cuerpo, opciones) => [200, { secreto: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x', qr: QR, auth: opciones.headers.Authorization }]);
    simularApi({
      'POST /usuarios/login': [200, { configurar_mfa: true, desafio: 'desafio-admin', usuario: { nombre: 'Jefe Estudio', email: 'jefe@gmail.com', rol: 'admin' } }],
      'POST /usuarios/mfa/configurar': configurar,
      'POST /usuarios/mfa/activar': activar,
      'GET /usuarios/yo': [200, { usuario: admin }],
      'GET /admin/tatuadores': [200, { tatuadores: [] }],
    });
    entrar();
    expect(await screen.findByRole('heading', { level: 1, name: 'Activa la verificación en dos pasos' })).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: /Código QR/ })).toHaveAttribute('src', QR);
    expect(configurar.mock.calls[0][1].headers.Authorization).toBe('Bearer desafio-admin');
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Código de 6 dígitos'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activar' }));
    const codigos = await screen.findByRole('list', { name: 'Códigos de respaldo' });
    expect(within(codigos).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['AAAA-BBBB', 'CCCC-DDDD']);
    expect(localStorage.getItem('inkbrain.sesion')).toBeNull();
    const continuar = screen.getByRole('button', { name: 'Continuar' });
    expect(continuar).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Ya guardé mis códigos/));
    fireEvent.click(continuar);
    expect(await screen.findByRole('heading', { level: 1, name: 'Tatuadores' })).toBeInTheDocument();
    expect(cookieSesion).toBe('token-admin');
    expect(localStorage.getItem('inkbrain.sesion')).not.toContain('token');
  });

  it('una sesión vieja de administrador sin segundo factor se cierra con un aviso', async () => {
    conSesion('admin', { 'GET /usuarios/yo': [403, { detail: { codigo: 'mfa_obligatorio', mensaje: 'x' } }] });
    render(<App />);
    expect(await screen.findByText(/el administrador debe activar la verificación en dos pasos/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Inicia sesión' })).toBeInTheDocument();
  });

  it('el cliente la activa y la quita desde su cuenta', async () => {
    const conMfa = { ...USUARIOS.cliente, mfa_activo: true };
    const desactivar = vi.fn(() => [200, { token: 'token-cliente', usuario: USUARIOS.cliente, mensaje: 'Verificación en dos pasos desactivada.' }]);
    conSesion('cliente', {
      'POST /usuarios/mfa/configurar': [200, { secreto: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x', qr: QR }],
      'POST /usuarios/mfa/activar': [200, { token: 'token-cliente', usuario: conMfa, codigos_respaldo: ['AAAA-BBBB'], mensaje: 'Verificación en dos pasos activada.' }],
      'POST /usuarios/mfa/desactivar': desactivar,
    });
    render(<App />);
    const abrir = async () => {
      fireEvent.click(screen.getByRole('button', { name: /Cuenta de Ana López/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Verificación en dos pasos/ }));
      return screen.findByRole('dialog', { name: 'Verificación en dos pasos' });
    };
    let dialogo = await abrir();
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Activar' }));
    fireEvent.change(await within(dialogo).findByLabelText('Código de 6 dígitos'), { target: { value: '111111' } });
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Activar' }));
    fireEvent.click(await within(dialogo).findByLabelText(/Ya guardé mis códigos/));
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Continuar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem('inkbrain.sesion')).usuario.mfa_activo).toBe(true);

    dialogo = await abrir();
    expect(within(dialogo).getByText(/Activa\. Al iniciar sesión/)).toBeInTheDocument();
    fireEvent.change(within(dialogo).getByLabelText('Contraseña'), { target: { value: 'clave1234' } });
    fireEvent.change(within(dialogo).getByLabelText('Código de 6 dígitos'), { target: { value: '222222' } });
    fireEvent.click(within(dialogo).getByRole('button', { name: /Quitar verificación/ }));
    await waitFor(() => expect(desactivar).toHaveBeenCalledWith({ contrasena: 'clave1234', codigo: '222222' }, expect.anything()));
    expect(await screen.findByText('Verificación en dos pasos desactivada.')).toBeInTheDocument();
  });
});

describe('comprobantes firmados digitalmente', () => {
  const DOC = {
    comprobante: { folio: 'cita-u-ana-2030-03-05-14:00', cliente: 'Ana López', tatuador: 'Vale Thorne', fecha: '2030-03-05', hora: '14:00', cotizacion_mxn: 3250, estado: 'pendiente', emitido_en: '2026-12-07T20:00:00+00:00' },
    firma: 'firma-ed25519', algoritmo: 'Ed25519', kid: 'comprobantes-abc',
  };
  let descargas;
  beforeEach(() => {
    descargas = [];
    URL.createObjectURL = vi.fn(() => 'blob:comprobante');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { descargas.push(this.download); });
  });
  afterEach(() => vi.restoreAllMocks());

  it('el cliente descarga el comprobante firmado de su cita', async () => {
    const vale = { id: USUARIOS.tatuador.id, nombre: USUARIOS.tatuador.nombre };
    const pedir = vi.fn(() => [200, DOC]);
    conSesion('cliente', { 'GET /citas/cita-u-ana-2030-03-05-14:00/comprobante': pedir },
      backendCitas([citaDe(USUARIOS.cliente, vale, { fecha: '2030-03-05', hora: '14:00' })]));
    render(<App />);
    fireEvent.click(within(screen.getAllByRole('navigation', { name: 'Secciones' })[1]).getByRole('button', { name: /Mis citas/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Comprobante firmado' }));
    await waitFor(() => expect(descargas).toEqual(['comprobante-inkbrain-cita-u-a.json']));
    expect(pedir).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Lleva la firma digital del estudio/)).toBeInTheDocument();
  });

  const subir = (contenido) => fireEvent.change(screen.getByLabelText(/Archivo del comprobante/), {
    target: { files: [new File([contenido], 'comprobante.json', { type: 'application/json' })] },
  });
  const abrirComprobantes = async () => {
    render(<App />);
    fireEvent.click(within(screen.getAllByRole('navigation', { name: 'Secciones' })[1]).getByRole('button', { name: /Comprobantes/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Comprobantes' })).toBeInTheDocument();
  };

  it('el administrador verifica un comprobante auténtico y ve sus datos', async () => {
    const verificar = vi.fn((cuerpo) => [200, { valido: true, motivo: 'La firma es auténtica.', comprobante: cuerpo.comprobante }]);
    conSesion('admin', { 'GET /admin/tatuadores': [200, { tatuadores: [] }], 'POST /comprobantes/verificar': verificar });
    await abrirComprobantes();
    subir(JSON.stringify(DOC));
    const alerta = await screen.findByText('Comprobante auténtico');
    expect(verificar.mock.calls[0][0]).toEqual(DOC);
    const resultado = alerta.closest('.alert');
    expect(within(resultado).getByText('Ana López')).toBeInTheDocument();
    expect(within(resultado).getByText('Vale Thorne')).toBeInTheDocument();
  });

  it('un comprobante alterado o un archivo cualquiera se marcan como no válidos', async () => {
    const verificar = vi.fn(() => [200, { valido: false, motivo: 'La firma no coincide: el comprobante fue modificado o no lo emitió InkBrain.', comprobante: null }]);
    conSesion('admin', { 'GET /admin/tatuadores': [200, { tatuadores: [] }], 'POST /comprobantes/verificar': verificar });
    await abrirComprobantes();
    subir(JSON.stringify({ ...DOC, comprobante: { ...DOC.comprobante, cotizacion_mxn: 1 } }));
    expect(await screen.findByText('Comprobante no válido')).toBeInTheDocument();
    expect(screen.getByText(/fue modificado/)).toBeInTheDocument();

    subir('esto no es json');
    expect(await screen.findByText('El archivo no es un comprobante de InkBrain.')).toBeInTheDocument();
    expect(verificar).toHaveBeenCalledTimes(1);
  });
});

describe('integridad de la imagen', () => {
  it('la huella SHA-256 coincide con la que calcula el servidor (Python hashlib)', async () => {
    expect(await huellaSHA256('data:image/png;base64,iVBORw0KGgo=')).toBe('e1e10747c2374f621aa59fefede6ef99dc6acdb41b267ab4af408d5529f89ea8');
    expect(await huellaSHA256('https://image.pollinations.ai/prompt/rosa')).toBeNull();
    expect(await huellaSHA256(null)).toBeNull();
  });
});

describe('formato', () => {
  it('formatea pesos mexicanos con separador de miles', () => {
    expect(formatMXN(3450)).toBe('$3,450 MXN');
    expect(formatMXN(3450, { conMoneda: false })).toBe('$3,450');
  });

  it('devuelve el texto original si la fecha no es ISO', () => {
    expect(formatFecha('mañana')).toBe('mañana');
    expect(formatFecha('')).toBe('Sin fecha');
  });
});

describe('administrador: da de alta a los tatuadores', () => {
  const TATUADORES = [
    { id: 't1', nombre: 'Kae Vance', email: 'kae@gmail.com', especialidad: 'Realismo', estado: 'invitacion' },
    { id: 't2', nombre: 'Vale Thorne', email: 'vale@gmail.com', especialidad: null, estado: 'activo' },
  ];

  it('solo ve el panel de tatuadores, no el estudio ni la agenda', async () => {
    conSesion('admin', { 'GET /admin/tatuadores': [200, { tatuadores: TATUADORES }] });
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: 'Tatuadores' })).toBeInTheDocument();
    expect(await screen.findByText('Kae Vance')).toBeInTheDocument();
    expect(screen.getByText('Invitación enviada')).toBeInTheDocument();
    expect(screen.getByText('1 activo')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Diseña tu tatuaje' })).not.toBeInTheDocument();
    const secciones = screen.getAllByRole('navigation', { name: 'Secciones' })[1];
    expect(within(secciones).getAllByRole('button').map((b) => b.textContent)).toEqual(['Tatuadores', 'Comprobantes']);
    expect(screen.getByText('Administración del estudio')).toBeInTheDocument();
  });

  it('da de alta a un tatuador y aparece en la lista', async () => {
    const alta = vi.fn((cuerpo) => [201, {
      mensaje: 'Enviamos a sora@gmail.com una invitación para que active su cuenta.',
      tatuador: { id: 't3', nombre: cuerpo.nombre, email: 'sora@gmail.com', especialidad: cuerpo.especialidad, estado: 'invitacion' },
    }]);
    conSesion('admin', { 'GET /admin/tatuadores': [200, { tatuadores: [] }], 'POST /admin/tatuadores': alta });
    render(<App />);
    expect(await screen.findByText('Aún no hay tatuadores')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Nombre completo'), { target: { value: 'Sora Takahashi' } });
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'sora@gmail' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dar de alta' }));
    expect(screen.getByText(/Escribe un correo válido/)).toBeInTheDocument();
    expect(alta).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'sora@gmail.com' } });
    fireEvent.change(screen.getByLabelText('Especialidad (opcional)'), { target: { value: 'Irezumi' } });
    fireEvent.change(screen.getByLabelText('Tarifa base en MXN (opcional)'), { target: { value: '1100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dar de alta' }));

    expect(await screen.findByText('Sora Takahashi')).toBeInTheDocument();
    expect(alta.mock.calls[0][0]).toEqual({ nombre: 'Sora Takahashi', email: 'sora@gmail.com', especialidad: 'Irezumi', tarifa_base: 1100 });
    // Petición que cambia datos: lleva el token CSRF de la cookie en la cabecera
    expect(alta.mock.calls[0][1].headers['X-CSRF-Token']).toBe('csrf-de-prueba');
    expect(screen.getByText(/invitación para que active su cuenta/)).toBeInTheDocument();
    expect(screen.getByLabelText('Nombre completo')).toHaveValue('');
  });

  it('muestra el error de la API, por ejemplo un alta duplicada', async () => {
    conSesion('admin', {
      'GET /admin/tatuadores': [200, { tatuadores: TATUADORES }],
      'POST /admin/tatuadores': [409, { detail: 'Ese tatuador ya está dado de alta.' }],
    });
    render(<App />);
    fireEvent.change(screen.getByLabelText('Nombre completo'), { target: { value: 'Vale Thorne' } });
    fireEvent.change(screen.getByLabelText('Correo electrónico'), { target: { value: 'vale@gmail.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dar de alta' }));
    expect(await screen.findByText('Ese tatuador ya está dado de alta.')).toBeInTheDocument();
  });

  it('da de baja con confirmación y luego reactiva', async () => {
    const baja = vi.fn(() => [200, { mensaje: 'Vale Thorne quedó dado de baja.', tatuador: { ...TATUADORES[1], estado: 'baja' } }]);
    const reactivar = vi.fn(() => [200, { mensaje: 'Vale Thorne puede volver a entrar.', tatuador: TATUADORES[1] }]);
    // Baja y reactivación son una actualización parcial del tatuador: PATCH { activo }
    conSesion('admin', {
      'GET /admin/tatuadores': [200, { tatuadores: TATUADORES }],
      'PATCH /admin/tatuadores/t2': (cuerpo) => (cuerpo.activo ? reactivar() : baja()),
    });
    render(<App />);
    const fila = (await screen.findByText('Vale Thorne')).closest('li');
    fireEvent.click(within(fila).getByRole('button', { name: /Dar de baja/ }));

    const dialogo = await screen.findByRole('dialog');
    expect(within(dialogo).getByText(/Su historial se conserva/)).toBeInTheDocument();
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Dar de baja' }));

    const filaBaja = (await screen.findByText('De baja')).closest('li');
    expect(baja).toHaveBeenCalledTimes(1);
    fireEvent.click(within(filaBaja).getByRole('button', { name: /Reactivar/ }));
    await waitFor(() => expect(reactivar).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('1 activo')).toBeInTheDocument();
  });

  it('reasigna las citas pendientes de un tatuador dado de baja', async () => {
    const deBaja = { id: 't3', nombre: 'Sora T', email: 'sora@gmail.com', especialidad: null, estado: 'baja', citas_pendientes: 2 };
    const citas = [
      { id: 'c1', cliente: 'Ana López', fecha: '2030-01-10', hora: '14:00', duracion_horas: 2 },
      { id: 'c2', cliente: 'Beto Ruiz', fecha: '2030-01-11', hora: '11:00', duracion_horas: 2 },
    ];
    let pendientes = 2;
    const reasignar = vi.fn((cuerpo, opciones) => {
      if (opciones.method !== 'PATCH') return null;
      pendientes -= 1;
      return [200, { mensaje: 'Cita reasignada a Vale Thorne.', cita: {} }];
    });
    conSesion('admin', {
      'GET /admin/tatuadores': () => [200, { tatuadores: [...TATUADORES, { ...deBaja, citas_pendientes: pendientes }] }],
      'GET /tatuadores/t3/citas-pendientes': [200, { citas }],
      'PATCH /citas/c1/tatuador': reasignar,
      'PATCH /citas/c2/tatuador': [409, { detail: 'Vale Thorne ya tiene una cita a esa hora. Elige otro tatuador.' }],
    });
    render(<App />);
    const fila = (await screen.findByText('Sora T')).closest('li');
    expect(within(fila).getByText('2 citas por reasignar')).toBeInTheDocument();
    expect(within(fila).queryByRole('button', { name: /Eliminar/ })).not.toBeInTheDocument();
    fireEvent.click(within(fila).getByRole('button', { name: /Reasignar citas/ }));

    const dialogo = await screen.findByRole('dialog', { name: 'Reasignar citas de Sora T' });
    const selectAna = await within(dialogo).findByLabelText('Nuevo tatuador para la cita de Ana López');
    // Solo se ofrecen tatuadores activos (Kae aún no acepta su invitación)
    expect(within(selectAna).getAllByRole('option').map((o) => o.textContent)).toEqual(['Elige un tatuador…', 'Vale Thorne']);
    fireEvent.change(selectAna, { target: { value: 't2' } });
    fireEvent.click(within(within(dialogo).getByRole('region', { name: 'Cita de Ana López' })).getByRole('button', { name: 'Reasignar' }));
    await waitFor(() => expect(within(dialogo).queryByText('Ana López')).not.toBeInTheDocument());
    expect(reasignar.mock.calls[0][0]).toEqual({ tatuador_id: 't2' });

    const beto = within(dialogo).getByRole('region', { name: 'Cita de Beto Ruiz' });
    fireEvent.change(within(beto).getByRole('combobox'), { target: { value: 't2' } });
    fireEvent.click(within(beto).getByRole('button', { name: 'Reasignar' }));
    expect(await within(beto).findByRole('alert')).toHaveTextContent('ya tiene una cita a esa hora');

    fireEvent.click(within(dialogo).getByRole('button', { name: 'Cerrar' }));
    expect(await screen.findByText('1 cita por reasignar')).toBeInTheDocument();
  });

  it('edita nombre, especialidad y tarifa de un tatuador', async () => {
    const editar = vi.fn((cuerpo) => [200, {
      mensaje: `Datos de ${cuerpo.nombre} actualizados.`,
      tatuador: { ...TATUADORES[1], ...cuerpo },
    }]);
    conSesion('admin', { 'GET /admin/tatuadores': [200, { tatuadores: TATUADORES }], 'PUT /admin/tatuadores/t2': editar });
    render(<App />);
    const fila = (await screen.findByText('Vale Thorne')).closest('li');
    fireEvent.click(within(fila).getByRole('button', { name: /Editar/ }));

    const dialogo = await screen.findByRole('dialog', { name: 'Editar tatuador' });
    expect(within(dialogo).getByText('vale@gmail.com')).toBeInTheDocument();
    expect(within(dialogo).getByLabelText('Nombre completo')).toHaveValue('Vale Thorne');
    fireEvent.change(within(dialogo).getByLabelText('Nombre completo'), { target: { value: ' ' } });
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Guardar cambios' }));
    expect(within(dialogo).getByText('Escribe el nombre del tatuador.')).toBeInTheDocument();
    expect(editar).not.toHaveBeenCalled();

    fireEvent.change(within(dialogo).getByLabelText('Nombre completo'), { target: { value: 'Valeria Thorne' } });
    fireEvent.change(within(dialogo).getByLabelText('Especialidad (opcional)'), { target: { value: 'Fine line' } });
    fireEvent.change(within(dialogo).getByLabelText('Tarifa base en MXN (opcional)'), { target: { value: '950' } });
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Guardar cambios' }));

    expect(await screen.findByText('Valeria Thorne')).toBeInTheDocument();
    expect(editar.mock.calls[0][0]).toEqual({ nombre: 'Valeria Thorne', especialidad: 'Fine line', tarifa_base: 950 });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText(/Tarifa \$950/)).toBeInTheDocument();
  });

  it('solo deja eliminar a un tatuador dado de baja, y pide confirmación', async () => {
    const eliminar = vi.fn(() => [200, { mensaje: 'Kae Vance fue eliminado definitivamente.', id: 't1' }]);
    conSesion('admin', {
      'GET /admin/tatuadores': [200, { tatuadores: [{ ...TATUADORES[0], estado: 'baja' }, TATUADORES[1]] }],
      'DELETE /admin/tatuadores/t1': eliminar,
    });
    render(<App />);
    const activo = (await screen.findByText('Vale Thorne')).closest('li');
    expect(within(activo).queryByRole('button', { name: /Eliminar/ })).not.toBeInTheDocument();

    const deBaja = screen.getByText('Kae Vance').closest('li');
    fireEvent.click(within(deBaja).getByRole('button', { name: /Eliminar/ }));
    const dialogo = await screen.findByRole('dialog', { name: /Eliminar a Kae Vance definitivamente/ });
    expect(within(dialogo).getByText(/no se puede deshacer/)).toBeInTheDocument();
    expect(eliminar).not.toHaveBeenCalled();
    fireEvent.click(within(dialogo).getByRole('button', { name: 'Eliminar definitivamente' }));

    await waitFor(() => expect(screen.queryByText('Kae Vance')).not.toBeInTheDocument());
    expect(eliminar).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Kae Vance fue eliminado definitivamente.')).toBeInTheDocument();
  });

  it('reenvía la invitación a quien no ha activado su cuenta', async () => {
    const reenviar = vi.fn(() => [200, { mensaje: 'Invitación reenviada a kae@gmail.com.' }]);
    conSesion('admin', {
      'GET /admin/tatuadores': [200, { tatuadores: TATUADORES }],
      'POST /admin/tatuadores/t1/invitaciones': reenviar,
    });
    render(<App />);
    const fila = (await screen.findByText('Kae Vance')).closest('li');
    expect(within(screen.getByText('Vale Thorne').closest('li')).queryByRole('button', { name: /Reenviar/ })).not.toBeInTheDocument();
    fireEvent.click(within(fila).getByRole('button', { name: /Reenviar invitación/ }));
    expect(await screen.findByText('Invitación reenviada a kae@gmail.com.')).toBeInTheDocument();
  });
});
