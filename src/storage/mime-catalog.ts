export type FileCategory = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';

export type MimeRule = {
  ext: string;
  category: FileCategory;
  sniff?: (head: Buffer) => boolean;
};

const startsWith = (...bytes: number[]) => (head: Buffer) => bytes.every((b, i) => head[i] === b);

export const MIME_RULES: ReadonlyMap<string, MimeRule> = new Map([
  ['application/pdf', { ext: '.pdf', category: 'document', sniff: startsWith(0x25, 0x50, 0x44, 0x46) }],
  ['image/jpeg', { ext: '.jpg', category: 'image', sniff: startsWith(0xff, 0xd8, 0xff) }],
  ['image/png', { ext: '.png', category: 'image', sniff: startsWith(0x89, 0x50, 0x4e, 0x47) }],
  ['image/gif', { ext: '.gif', category: 'image', sniff: startsWith(0x47, 0x49, 0x46) }],
  ['image/webp', { ext: '.webp', category: 'image', sniff: startsWith(0x52, 0x49, 0x46, 0x46) }],
  ['image/svg+xml', { ext: '.svg', category: 'image' }],
  ['video/mp4', { ext: '.mp4', category: 'video', sniff: startsWith(0x00, 0x00, 0x00) }],
  ['video/webm', { ext: '.webm', category: 'video', sniff: startsWith(0x1a, 0x45, 0xdf, 0xa3) }],
  ['video/quicktime', { ext: '.mov', category: 'video' }],
  ['audio/mpeg', { ext: '.mp3', category: 'audio', sniff: startsWith(0x49, 0x44, 0x33) }],
  ['audio/wav', { ext: '.wav', category: 'audio', sniff: startsWith(0x52, 0x49, 0x46, 0x46) }],
  ['audio/ogg', { ext: '.ogg', category: 'audio', sniff: startsWith(0x4f, 0x67, 0x67, 0x53) }],
  ['audio/webm', { ext: '.weba', category: 'audio' }],
  ['application/msword', { ext: '.doc', category: 'document', sniff: startsWith(0xd0, 0xcf, 0x11, 0xe0) }],
  [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    { ext: '.docx', category: 'document', sniff: startsWith(0x50, 0x4b) },
  ],
  ['application/vnd.ms-excel', { ext: '.xls', category: 'document', sniff: startsWith(0xd0, 0xcf, 0x11, 0xe0) }],
  [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    { ext: '.xlsx', category: 'document', sniff: startsWith(0x50, 0x4b) },
  ],
  [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    { ext: '.pptx', category: 'document', sniff: startsWith(0x50, 0x4b) },
  ],
  ['text/plain', { ext: '.txt', category: 'document' }],
  ['text/csv', { ext: '.csv', category: 'document' }],
  ['application/zip', { ext: '.zip', category: 'archive', sniff: startsWith(0x50, 0x4b) }],
  ['application/json', { ext: '.json', category: 'document' }],
]);

export function baseMime(mime: string): string {
  return mime.split(';')[0]?.trim().toLowerCase() || mime;
}

export function categoryForMime(mime: string): FileCategory {
  return MIME_RULES.get(baseMime(mime))?.category ?? 'other';
}
