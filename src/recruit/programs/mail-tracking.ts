import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { LinkSigner } from './link-signer.js';
import { loadPrograms } from './program-settings.js';

const OPEN = 'mail-open';
const CLICK = 'mail-click';
/** A tag, or a bare URL in text: tags (and so attribute values) pass through untouched. */
const TAG_OR_URL = /<[^>]*>|\bhttps?:\/\/[^\s<>"']+/g;
const TRAILING = /[.,;:!?)\]]+$/;

export const TRANSPARENT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function unescapeAmp(value: string): string {
  return value.replace(/&amp;/g, '&');
}

/**
 * Email engagement: a 1×1 open pixel and signed click redirects, keyed by the communication id.
 * Click targets are signed with the id, so the redirect cannot be used to send people elsewhere.
 * Opens are indicative only (privacy proxies prefetch images; some clients block them).
 */
export class MailTracking {
  readonly #root: string;

  constructor(
    private readonly signer: LinkSigner,
    apiPublicUrl: string,
  ) {
    this.#root = `${apiPublicUrl.replace(/\/$/, '')}/api/v1/careers/t`;
  }

  async enabled(tx: SqlExecutor, workspaceId: string): Promise<boolean> {
    return (await loadPrograms(tx, workspaceId)).tracking.emailEngagement;
  }

  openUrl(communicationId: string): string {
    return `${this.#root}/o/${this.signer.sign(OPEN, communicationId)}.gif`;
  }

  clickUrl(communicationId: string, url: string): string {
    return `${this.#root}/c/${communicationId}?u=${encodeURIComponent(url)}&s=${this.signer.mac(CLICK, `${communicationId}\n${url}`)}`;
  }

  verifyOpen(token: string): string | null {
    return this.signer.verify(OPEN, token.replace(/\.gif$/, ''));
  }

  verifyClick(communicationId: string, url: string, mac: string): boolean {
    return /^https?:\/\//i.test(url) && this.signer.check(CLICK, `${communicationId}\n${url}`, mac);
  }

  /** Turns bare links in generated HTML into tracked anchors and appends the open pixel. */
  instrument(html: string, communicationId: string): string {
    let inAnchor = false;
    const linked = html.replace(TAG_OR_URL, (match) => {
      if (match.startsWith('<')) {
        if (/^<a[\s>]/i.test(match)) inAnchor = true;
        else if (/^<\/a\s*>/i.test(match)) inAnchor = false;
        return match;
      }
      // Text of an existing anchor stays as written.
      if (inAnchor) return match;
      const trail = match.match(TRAILING)?.[0] ?? '';
      const shown = trail ? match.slice(0, -trail.length) : match;
      const target = unescapeAmp(shown);
      // Unsubscribe must work in one click even when tracking is blocked.
      const href = target.includes('/unsubscribe/') ? shown : this.clickUrl(communicationId, target).replace(/&/g, '&amp;');
      return `<a href="${href}">${shown}</a>${trail}`;
    });
    const pixel = `<img src="${this.openUrl(communicationId)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />`;
    return linked.endsWith('</div>') ? `${linked.slice(0, -6)}${pixel}</div>` : `${linked}${pixel}`;
  }
}
