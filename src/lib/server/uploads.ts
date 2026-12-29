import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Largest accepted pasted image, in bytes. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type ImageCheck =
	| { ok: true; mime: string }
	| { ok: false; error: 'empty' | 'too_large' | 'unsupported_type' };

export type UploadDto = {
	id: string;
	url: string;
	mime: string;
	size: number;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWithAscii(bytes: Uint8Array, offset: number, text: string): boolean {
	if (bytes.length < offset + text.length) return false;
	for (let index = 0; index < text.length; index += 1) {
		if (bytes[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

// The stored type comes from the bytes, never from the client header or the
// file name, so an HTML or SVG upload cannot be served as an image.
export function detectImageType(bytes: Uint8Array): string | null {
	if (bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
		return 'image/png';
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}
	if (startsWithAscii(bytes, 0, 'GIF87a') || startsWithAscii(bytes, 0, 'GIF89a')) {
		return 'image/gif';
	}
	if (startsWithAscii(bytes, 0, 'RIFF') && startsWithAscii(bytes, 8, 'WEBP')) {
		return 'image/webp';
	}
	return null;
}

export function checkImageBytes(bytes: Uint8Array): ImageCheck {
	if (bytes.length === 0) return { ok: false, error: 'empty' };
	if (bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: 'too_large' };
	const mime = detectImageType(bytes);
	if (!mime) return { ok: false, error: 'unsupported_type' };
	return { ok: true, mime };
}

export function saveImageUpload(
	db: DatabaseSync,
	participantId: string,
	bytes: Uint8Array,
	mime: string,
	now = new Date()
): UploadDto {
	const id = randomBytes(16).toString('base64url');
	db.prepare(
		`INSERT INTO uploads (id, participant_id, mime, size, data, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`
	).run(id, participantId, mime, bytes.length, bytes, now.toISOString());
	return { id, url: `/api/uploads/${id}`, mime, size: bytes.length };
}

export function getImageUpload(
	db: DatabaseSync,
	id: string
): { mime: string; size: number; data: Uint8Array } | null {
	const row = db.prepare('SELECT mime, size, data FROM uploads WHERE id = ?').get(id) as
		| { mime: string; size: number; data: Uint8Array }
		| undefined;
	if (!row) return null;
	return { mime: row.mime, size: Number(row.size), data: row.data };
}
