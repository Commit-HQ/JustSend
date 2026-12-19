// The Worker. Cloudflare runs it only for /api/* (wrangler.jsonc): every other address is a static file.
// The routes it will answer are in docs/signaling.md; until they exist, everything is a JSON 404.

export { Room } from './room';
export { Stats } from './stats';

export default {
	async fetch(): Promise<Response> {
		return Response.json({ error: 'not-found' }, { status: 404 });
	}
} satisfies ExportedHandler<Env>;
