/**
 * Send `body` as JSON to `url` and return the response status along with
 * the parsed JSON response body. For tests that check what an HTTP server
 * answers to a given request body.
 */
export async function sendJSON(url: string | URL, body: unknown, method: string = 'POST'): Promise<{ status: number; body: unknown; }> {
	const response = await fetch(url, {
		method,
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify(body)
	});

	return({ status: response.status, body: await response.json() });
}
