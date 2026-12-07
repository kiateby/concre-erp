// ══════════════════════════════════════════════════════════════
// CONCRE ERP — Radar Comercial IA
// Servidor intermediario (Vercel Serverless Function)
// Protege las claves de Google Places, Tavily y Firecrawl — el
// navegador nunca las ve. Solo responde si recibe el token correcto.
// ══════════════════════════════════════════════════════════════

// ── Pase de sesión del ERP (el mismo que entrega /api/login) ──
// Se verifica aquí mismo con la criptografía integrada de Node, sin importar otros archivos.
function deB64u(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
async function sesionValida(req) {
  const secreto = process.env.SUPABASE_JWT_SECRET || '';
  if (!secreto) return false;
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const p = token.split('.');
  if (p.length !== 3) return false;
  try {
    const cabeza = JSON.parse(deB64u(p[0]).toString('utf8'));
    if (cabeza.alg !== 'HS256') return false;
    const llave = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const ok = await globalThis.crypto.subtle.verify('HMAC', llave, deB64u(p[2]), new TextEncoder().encode(p[0] + '.' + p[1]));
    if (!ok) return false;
    const d = JSON.parse(deB64u(p[1]).toString('utf8'));
    return !!(d && d.exp && d.exp * 1000 > Date.now() && d.role === 'authenticated' && d.erp_uid);
  } catch (e) { return false; }
}

export default async function handler(req, res) {
  // CORS: permite que el ERP (en su dominio) llame a esta función
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-radar-token, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Use POST.' });
  }

  // ── Seguridad (7-dic-2026, fase 1 de 2) ──
  // Pasa quien trae la sesión del ERP O el token de siempre: así nadie pierde acceso.
  // Fase 2 (después de confirmar con Kia): poner RADAR_SOLO_SESION = 1 en Vercel y el token deja de servir.
  // Si algo falla, se borra esa variable y vuelve a funcionar como antes, sin tocar código.
  const conSesion = await sesionValida(req);
  const tokenRecibido = req.headers['x-radar-token'];
  const tokenBueno = !!tokenRecibido && tokenRecibido === process.env.RADAR_SECRET_TOKEN;
  const soloSesion = process.env.RADAR_SOLO_SESION === '1';
  res.setHeader('X-Radar-Acceso', conSesion ? 'sesion' : (tokenBueno ? 'token' : 'no'));
  if (!conSesion && (soloSesion || !tokenBueno)) {
    return res.status(401).json({ error: soloSesion ? 'No autorizado: inicie sesión en el ERP.' : 'Token inválido o ausente.' });
  }

  const { tipo, query, zona, categoria, url } = req.body || {};

  if (!tipo) {
    return res.status(400).json({ error: 'Falta el campo "tipo" (google_places | tavily | firecrawl).' });
  }

  try {
    if (tipo === 'google_places') {
      const resultado = await buscarGooglePlaces(query, zona, categoria);
      return res.status(200).json(resultado);
    }

    if (tipo === 'tavily') {
      const resultado = await buscarTavily(query);
      return res.status(200).json(resultado);
    }

    if (tipo === 'firecrawl') {
      const resultado = await leerConFirecrawl(url);
      return res.status(200).json(resultado);
    }

    return res.status(400).json({ error: 'Tipo de búsqueda no reconocido.' });

  } catch (err) {
    console.error('radar-search error:', err);
    return res.status(500).json({ error: 'Error interno al consultar la fuente externa.', detalle: err.message });
  }
}

// ── Google Places API (New) — Text Search ──
async function buscarGooglePlaces(query, zona, categoria) {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_PLACES_API_KEY no configurada en Vercel.');

  const textoQuery = `${categoria || ''} ${query || ''} ${zona || 'Costa Rica'}`.trim();

  const url2 = 'https://places.googleapis.com/v1/places:searchText';
  const response = await fetch(url2, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      // FieldMask: solo pedimos los campos que necesitamos (más barato = nivel Essentials)
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.googleMapsUri,places.types'
    },
    body: JSON.stringify({
      textQuery: textoQuery,
      languageCode: 'es',
      maxResultCount: 20
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Google Places respondió ${response.status}: ${errBody}`);
  }

  const data = await response.json();
  const places = data.places || [];

  return {
    fuente: 'google_places',
    total: places.length,
    resultados: places.map(p => ({
      nombre: p.displayName?.text || 'Sin nombre',
      direccion: p.formattedAddress || '',
      telefono: p.nationalPhoneNumber || p.internationalPhoneNumber || '',
      sitio_web: p.websiteUri || '',
      calificacion: p.rating || null,
      num_resenas: p.userRatingCount || 0,
      google_maps_url: p.googleMapsUri || '',
      categorias: p.types || []
    }))
  };
}

// ── Tavily — búsqueda web (noticias, LinkedIn público, señales recientes) ──
async function buscarTavily(query) {
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) throw new Error('TAVILY_API_KEY no configurada en Vercel.');

  const response = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query: query,
      search_depth: 'basic',
      include_answer: false,
      max_results: 8
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Tavily respondió ${response.status}: ${errBody}`);
  }

  const data = await response.json();
  const resultados = data.results || [];

  return {
    fuente: 'tavily',
    total: resultados.length,
    resultados: resultados.map(r => ({
      titulo: r.title || '',
      url: r.url || '',
      contenido: r.content || '',
      score_relevancia: r.score || 0
    }))
  };
}

// ── Firecrawl — lee a fondo una URL específica (noticia, página municipal, sitio de empresa) ──
// A diferencia de Tavily (que ENCUENTRA páginas relevantes), Firecrawl LEE una página ya
// identificada y la convierte en texto limpio para extraer detalles que el snippet de
// búsqueda no alcanza a mostrar (nombre completo de la empresa, ubicación exacta, tipo de obra).
async function leerConFirecrawl(targetUrl) {
  const apiKey = process.env.FIRECRAWL_API_KEY;
  if (!apiKey) throw new Error('FIRECRAWL_API_KEY no configurada en Vercel.');
  if (!targetUrl) throw new Error('Falta el campo "url" para Firecrawl.');

  const response = await fetch('https://api.firecrawl.dev/v1/scrape', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      url: targetUrl,
      formats: ['markdown'],
      onlyMainContent: true
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Firecrawl respondió ${response.status}: ${errBody}`);
  }

  const data = await response.json();
  const contenido = data?.data?.markdown || '';

  return {
    fuente: 'firecrawl',
    url: targetUrl,
    // Limitamos el texto devuelto para no inflar el tamaño de la respuesta innecesariamente
    contenido: contenido.slice(0, 3000)
  };
}
