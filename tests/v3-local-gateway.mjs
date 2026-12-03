import http from 'node:http';

const gatewayPort = Number(process.env.V3_TEST_GATEWAY_PORT || 5547);
const appOrigin = process.env.V3_TEST_APP_URL || 'http://127.0.0.1:3103';
const authPort = Number(process.env.V3_TEST_AUTH_PORT || 5548);
const restPort = Number(process.env.V3_TEST_REST_PORT || 5549);

const server = http.createServer((request, response) => {
  response.setHeader('Access-Control-Allow-Origin', appOrigin);
  response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] || '*');
  response.setHeader('Access-Control-Expose-Headers', 'content-range, range-unit');
  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }
  const url = new URL(request.url, 'http://127.0.0.1');
  const target = /^\/(auth|rest)\/v1(?=\/|$)/.exec(url.pathname);
  if (!target) {
    response.writeHead(404).end();
    return;
  }

  const port = target[1] === 'auth' ? authPort : restPort;
  const path = (url.pathname.slice(target[0].length) || '/') + url.search;
  const upstream = http.request({
    hostname: '127.0.0.1', port, path, method: request.method, headers: request.headers,
  }, upstreamResponse => {
    response.statusCode = upstreamResponse.statusCode;
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (!name.startsWith('access-control-') && name !== 'connection') response.setHeader(name, value);
    }
    upstreamResponse.pipe(response);
  });
  upstream.setTimeout(15000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
});
server.listen(gatewayPort, '127.0.0.1');
