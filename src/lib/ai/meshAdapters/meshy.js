// Meshy API v2 creates one task for either text or image input.
// Preview returns an untextured mesh; Refine adds PBR textures in the same task.
//
// Auth: `Authorization: Bearer <MESHY_API_KEY>`. Note: the returned GLB is a signed
// URL on Meshy's CDN — if the browser blocks it for CORS, that surfaces as a network
// error in fetchResult; documented in docs/ai/generation.md.
// API docs: https://docs.meshy.ai/api/v2

import { AiRedirectError, fetchKeyed } from '../aiErrors.js'; // a leaf: a keyed request stops at a redirect
import { APP_VERSION } from '../../version.js';

const TEXT_TO_3D = '/openapi/v2/text-to-3d';
const IMAGE_TO_3D = '/openapi/v2/image-to-3d';
const TASKS = '/openapi/v2/tasks';
/** Meshy refuses a longer texture_prompt with a 400 */
const TEXTURE_PROMPT_MAX = 800;

/** @param {any} config @param {boolean} [json] */
function authHeaders(config, json) {
	/** @type {Record<string,string>} */
	const h = {
		Authorization: 'Bearer ' + (config.apiKey || ''),
		'User-Agent': 'theprototype.app/' + APP_VERSION
	};
	if (json) h['Content-Type'] = 'application/json';
	return h;
}

/** @param {any} config @param {any} body @param {string} path */
async function createTask(config, body, path) {
	const res = await fetchKeyed(config.baseUrl.replace(/\/+$/, '') + path, {
		method: 'POST',
		headers: authHeaders(config, true),
		body: JSON.stringify(body)
	});
	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new Error(describeError(res.status, text));
	}
	/** @type {any} */
	const json = await res.json().catch(() => ({}));
	const id = json.id || json.result;
	if (!id) throw new Error('Meshy did not return a task id');
	return id;
}

/**
 * @param {any} config
 * @param {{prompt: string, seed?: number, image?: {mimeType: string, data: string}}} params
 * @returns {Promise<{taskId: string}>}
 */
export async function submit(config, params) {
	if (!config.apiKey) throw new Error('Meshy needs an API key (set it in Settings)');
	const textured = config.mode === 'refine';
	const source = params.image
		? {
				image_url: 'data:' + params.image.mimeType + ';base64,' + params.image.data,
				...(textured && params.prompt ? { texture_prompt: params.prompt.slice(0, TEXTURE_PROMPT_MAX) } : {})
			}
		: { prompt: params.prompt };
	const taskId = await createTask(
		config,
		{
			...source,
			ai_model: 'latest',
			should_texture: textured,
			should_remesh: true,
			...(textured ? { texture_model: 'meshy-7' } : {})
		},
		params.image ? IMAGE_TO_3D : TEXT_TO_3D
	);
	return { taskId };
}

/**
 * @param {any} config
 * @param {{taskId: string}} ref
 * @returns {Promise<{status: string, progress?: number, error?: string, resultRef?: any}>}
 */
export async function poll(config, ref) {
	/** @type {Response} */
	let res;
	try {
		res = await fetchKeyed(config.baseUrl.replace(/\/+$/, '') + TASKS + '/' + encodeURIComponent(ref.taskId), {
			headers: authHeaders(config, false)
		});
	} catch (e) {
		// a redirect will not go away: an error, not a blip the job keeps polling through
		if (e instanceof AiRedirectError) return { status: 'error', error: e.message };
		throw e;
	}
	if (!res.ok) {
		if (res.status === 404) return { status: 'running' }; // task not visible yet
		const text = await res.text().catch(() => '');
		return { status: 'error', error: describeError(res.status, text) };
	}
	/** @type {any} */
	const task = await res.json().catch(() => ({}));
	const st = String(task.status || '').toUpperCase();
	const progress = typeof task.progress === 'number' ? Math.max(0, Math.min(1, task.progress / 100)) : undefined;

	if (st === 'FAILED' || st === 'CANCELED') {
		return { status: 'error', error: (task.task_error && task.task_error.message) || 'Meshy task ' + st.toLowerCase() };
	}
	if (st === 'SUCCEEDED') {
		const urls = task.output && task.output.model_urls;
		const glb = urls && (urls.glb || urls.gltf);
		if (!glb) return { status: 'error', error: 'Meshy task succeeded but returned no GLB url' };
		return { status: 'done', resultRef: { url: glb } };
	}
	return { status: 'running', progress };
}

/**
 * @param {any} config
 * @param {{url: string}} resultRef
 * @returns {Promise<ArrayBuffer>}
 */
export async function fetchResult(config, resultRef) {
	// Signed CDN url, no auth header. assets.meshy.ai sends NO CORS headers (confirmed
	// against their CDN + docs 2026-07-27), so a direct browser fetch always fails —
	// and even a CAUGHT CORS failure paints a red error in the devtools console. For
	// known no-CORS hosts we therefore go straight through the asset-proxy CHAIN
	// (provider field → dev /proxy → the Cloudflare Worker → the peerjs box; see
	// assetProxyCandidates) and only fall back to a direct attempt if every proxy
	// fails. Unknown hosts still try direct first.
	const candidates = assetProxyCandidates(config);
	const viaProxies = async () => {
		/** @type {any} */
		let lastError = null;
		for (const proxy of candidates) {
			try {
				const res = await fetch(proxy + '?url=' + encodeURIComponent(resultRef.url));
				// a static host's SPA fallback answers unknown paths with 200 text/html —
				// that's "no proxy on this origin", not a model
				const type = res.headers.get('content-type') || '';
				if (res.ok && !type.includes('text/html')) return await res.arrayBuffer();
				lastError = new AssetHttpError(res.status, true);
			} catch (err) {
				lastError = err;
			}
		}
		throw lastError ?? new Error('no asset proxy configured');
	};
	let host = '';
	try {
		host = new URL(resultRef.url).hostname;
	} catch {}
	const corsBlocked = NO_CORS_HOSTS.includes(host);

	if (candidates.length && corsBlocked) {
		try {
			return await viaProxies();
		} catch {
			// every proxy down/misconfigured — the direct attempt below is a last
			// resort (it will log a CORS error, but we're on the error path already)
		}
	}
	try {
		const res = await fetch(resultRef.url);
		if (!res.ok) throw new AssetHttpError(res.status, false);
		return await res.arrayBuffer();
	} catch (err) {
		if (err instanceof AssetHttpError) {
			throw new Error('Downloading the Meshy GLB failed (' + err.status + ')');
		}
		// direct fetch died on CORS (TypeError)
		if (!candidates.length) {
			throw new Error(
				"Meshy's CDN blocks browser downloads (no CORS headers). Set an asset proxy on the Meshy provider (Settings → AI → Mesh providers)."
			);
		}
		if (corsBlocked) {
			// the proxy chain already failed above — don't loop back into it
			throw new Error('All asset proxies failed and the CDN blocks direct downloads — is the proxy up?');
		}
		try {
			return await viaProxies();
		} catch (proxyErr) {
			const status = proxyErr instanceof AssetHttpError ? ' (' + proxyErr.status + ')' : '';
			throw new Error('Asset-proxy download failed' + status);
		}
	}
}

/** CDNs that are KNOWN to never send Access-Control-Allow-Origin — skip the doomed
 * direct fetch for these (it would be caught, but each attempt logs a red CORS error
 * in the browser console). */
const NO_CORS_HOSTS = ['assets.meshy.ai'];

/**
 * Ordered asset-proxy candidates, tried until one succeeds (all serve the same
 * `?url=<encoded>` contract). Empty entries drop out (`||`-style — the Settings
 * form saves a blank field as '' and that must fall through):
 *   1. the provider's own assetProxy field
 *   2. the SAME-ORIGIN /proxy — in dev the vite middleware (vite.config.ts
 *      devAssetProxy), in prod a Worker route on the app's own hostname
 *      (theprototype.app/proxy* → the asset-proxy Worker). Zero config, no CORS;
 *      origins without such a route fail fast (viaProxies rejects the SPA-fallback
 *      HTML a static host may return for unknown paths)
 *   3. VITE_ASSET_PROXY (the Cloudflare Worker, proxy.theprototype.app)
 *   4. derived https://<VITE_PEER_HOST>/proxy (the peerjs box route, opt-in there)
 * @param {any} config @returns {string[]}
 */
function assetProxyCandidates(config) {
	// 54 X7: literal keys, never the whole env object (see errorReports.js)
	const peerHost = String(import.meta.env.VITE_PEER_HOST || '').trim();
	const raw = [
		String(config.assetProxy || '').trim(),
		'/proxy',
		String(import.meta.env.VITE_ASSET_PROXY || '').trim(),
		peerHost ? 'https://' + peerHost + '/proxy' : ''
	];
	return [...new Set(raw.filter(Boolean).map((p) => p.replace(/\/+$/, '')))];
}

/** Distinguishes an HTTP failure from the CORS TypeError inside fetchResult. */
class AssetHttpError extends Error {
	/** @param {number} status @param {boolean} [viaProxy] */
	constructor(status, viaProxy = false) {
		super('asset http ' + status);
		this.status = status;
		this.viaProxy = viaProxy;
	}
}

/** @param {number} status @param {string} detail */
function describeError(status, detail) {
	// 73 AI4: each says what to try
	if (status === 401 || status === 403) return 'Meshy rejected the API key — check it in Settings ▸ AI ▸ Mesh providers';
	if (status === 402) return 'Meshy: out of credits — add credits on meshy.ai, or switch the provider to Preview, which uses fewer';
	if (status === 429) return 'Meshy rate limit — wait a minute and try again';
	if (status === 413) return 'Meshy: the picture is too large — try a smaller one';
	let msg = '';
	try {
		const j = JSON.parse(detail);
		msg = j.message || j.error || '';
	} catch {
		msg = String(detail || '').slice(0, 150);
	}
	return 'Meshy error ' + status + (msg ? ': ' + msg : '');
}
