// Lowercase hex SHA-256, the format of the server's hashes and ETags, so the two compare as strings.
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
	return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}
