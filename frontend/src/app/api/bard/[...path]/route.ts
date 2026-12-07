import { NextRequest } from 'next/server';
import { API_URL } from '@/lib/config';

type Context = { params: Promise<{ path: string[] }> };

async function forward(request: NextRequest, { params }: Context) {
  const path = (await params).path.join('/');
  const allowed = /^(?:browser\/(?:session|register|token\/(?:reveal|rotate|revoke))|agents\/[\w-]+\/(?:wallet|wallet-balance|claim-faucet|mint-identity|notification-preferences))$/;
  if (!allowed.test(path)) return Response.json({ error: 'Unknown setup route.' }, { status: 404 });
  const mutation = request.method !== 'GET';
  if (mutation && request.headers.get('origin') !== request.nextUrl.origin) {
    return Response.json({ error: 'Invalid request origin.' }, { status: 403 });
  }
  try {
    const origin = (process.env.BARD_PREVIEW_API_ORIGIN || API_URL).replace(/\/$/, '');
    const upstream = await fetch(origin + '/api/' + path, {
      method: request.method,
      headers: { 'Content-Type': 'application/json', Cookie: request.headers.get('cookie') || '' },
      body: mutation ? await request.text() : undefined,
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(18_000),
    });
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
    for (const cookie of upstream.headers.getSetCookie()) headers.append('Set-Cookie', cookie);
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return Response.json({ error: 'Bard setup is temporarily unavailable.' }, { status: 503 });
  }
}

export const GET = forward;
export const POST = forward;
export const PUT = forward;
