/**
 * Types and parser for `anki-occlusion` fenced code blocks.
 *
 * Block format (YAML-like):
 *   id: 3f9a1c2e          (stable identity of the Anki note; written automatically)
 *   image: diagram.png
 *   header: My Quiz
 *   mode: hide-all        (hide-all = hide all, guess one · hide-one = hide one, guess one)
 *   masks:
 *     - id: 1
 *       x: 0.10
 *       y: 0.15
 *       width: 0.25
 *       height: 0.12
 *       label: Mitochondria
 *
 * Coordinates are fractions of the image dimensions (0–1).
 */

/** One rectangular region to hide/test on a card. */
export interface OcclusionMask {
	/** Unique mask id within the block (positive integer). */
	id: number;
	/** Left edge as fraction of image width (0–1). */
	x: number;
	/** Top edge as fraction of image height (0–1). */
	y: number;
	/** Mask width as fraction of image width (0–1). */
	width: number;
	/** Mask height as fraction of image height (0–1). */
	height: number;
	/** Answer label shown on the back of the generated card. */
	label: string;
}

/** `hide-all`: every mask is hidden on every card. `hide-one`: only the tested mask is hidden. */
export type OcclusionMode = "hide-all" | "hide-one";

export const DEFAULT_OCCLUSION_MODE: OcclusionMode = "hide-all";

/** Parsed representation of one `anki-occlusion` code block. */
export interface OcclusionBlock {
	/**
	 * Stable block id. It identifies the Anki note, so editing masks, labels or the header
	 * updates the same note and keeps review history. Empty when the block has none yet.
	 */
	id: string;
	mode: OcclusionMode;
	/** Image filename/path (wiki-link target syntax, resolved against vault). */
	image: string;
	/** Optional question header shown on the card front. */
	header: string;
	masks: OcclusionMask[];
	/** Vault path of the markdown file that contains this block. */
	sourceFile: string;
	/** Raw YAML between the fences (for hashing / re-serialization). */
	rawSource: string;
	/** The whole fenced block as it appears in the file (fences included). */
	fullMatch: string;
}

// ── internal helpers ──────────────────────────────────────────────────────────

function unquote(raw: string): string {
	const s = raw.trim();
	if (s.length >= 2) {
		const first = s[0];
		const last  = s[s.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			return s.slice(1, -1);
		}
	}
	return s;
}

function applyMaskProperty(line: string, mask: Partial<OcclusionMask>): void {
	const ci = line.indexOf(":");
	if (ci < 0) return;
	const key = line.slice(0, ci).trim();
	const val = unquote(line.slice(ci + 1));
	switch (key) {
		case "id":     mask.id     = parseInt(val, 10); break;
		case "x":      mask.x      = parseFloat(val);  break;
		case "y":      mask.y      = parseFloat(val);  break;
		case "width":  mask.width  = parseFloat(val);  break;
		case "height": mask.height = parseFloat(val);  break;
		case "label":  mask.label  = val;              break;
	}
}

function isMaskComplete(m: Partial<OcclusionMask>): m is OcclusionMask {
	return (
		typeof m.id     === "number" && !isNaN(m.id)     &&
		typeof m.x      === "number" && !isNaN(m.x)      &&
		typeof m.y      === "number" && !isNaN(m.y)      &&
		typeof m.width  === "number" && !isNaN(m.width)  && m.width  > 0 &&
		typeof m.height === "number" && !isNaN(m.height) && m.height > 0 &&
		typeof m.label  === "string"
	);
}

// ── public API ────────────────────────────────────────────────────────────────

/**
 * Parse the content between the `anki-occlusion` fences.
 * Returns `null` when the `image` key is absent.
 */
export function parseOcclusionSource(
	source: string,
	sourceFile: string,
	fullMatch = ""
): OcclusionBlock | null {
	const lines = source.split(/\r?\n/);
	let id      = "";
	let mode: OcclusionMode = DEFAULT_OCCLUSION_MODE;
	let image   = "";
	let header  = "";
	const masks: OcclusionMask[] = [];
	let inMasks = false;
	let currentMask: Partial<OcclusionMask> | null = null;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		if (!inMasks) {
			if (trimmed === "masks:") { inMasks = true; continue; }
			const ci = trimmed.indexOf(":");
			if (ci < 0) continue;
			const key = trimmed.slice(0, ci).trim();
			const val = unquote(trimmed.slice(ci + 1));
			if (key === "id")     id     = val;
			if (key === "image")  image  = val;
			if (key === "header") header = val;
			if (key === "mode" && (val === "hide-all" || val === "hide-one")) mode = val;
		} else {
			if (trimmed.startsWith("- ")) {
				if (currentMask && isMaskComplete(currentMask)) masks.push(currentMask);
				currentMask = {};
				const rest = trimmed.slice(2).trim();
				if (rest) applyMaskProperty(rest, currentMask);
			} else if (currentMask !== null) {
				applyMaskProperty(trimmed, currentMask);
			}
		}
	}

	if (currentMask && isMaskComplete(currentMask)) masks.push(currentMask);
	if (!image) return null;

	return { id, mode, image, header, masks, sourceFile, rawSource: source, fullMatch };
}

/** Extract all `anki-occlusion` code blocks from raw markdown file content. */
export function extractOcclusionBlocksFromContent(
	content: string,
	sourceFile: string
): OcclusionBlock[] {
	const blocks: OcclusionBlock[] = [];
	const re = /^```anki-occlusion[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;
	let m: RegExpExecArray | null;
	while ((m = re.exec(content)) !== null) {
		const block = parseOcclusionSource(m[1] ?? "", sourceFile, m[0]);
		if (block) blocks.push(block);
	}
	return blocks;
}

/** Serialize an occlusion config back to YAML source for writing inside the fences. */
export function serializeOcclusionBlock(opts: {
	id: string;
	mode: OcclusionMode;
	image: string;
	header: string;
	masks: OcclusionMask[];
}): string {
	const fmt = (n: number): string => {
		const s = n.toFixed(4);
		return s.replace(/(\.\d*[^0])0+$/, "$1").replace(/\.0+$/, "");
	};

	const lines: string[] = [
		`id: ${opts.id || newOcclusionBlockId()}`,
		`image: ${opts.image}`,
		`header: ${opts.header}`,
		`mode: ${opts.mode}`,
		`masks:`,
	];

	for (const m of opts.masks) {
		lines.push(`  - id: ${m.id}`);
		lines.push(`    x: ${fmt(m.x)}`);
		lines.push(`    y: ${fmt(m.y)}`);
		lines.push(`    width: ${fmt(m.width)}`);
		lines.push(`    height: ${fmt(m.height)}`);
		lines.push(`    label: ${m.label}`);
	}

	return lines.join("\n");
}

/** Fence regex shared by extraction and stripping. */
const OCCLUSION_FENCE_RE = /^```anki-occlusion[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*$/gm;

/** Remove all `anki-occlusion` blocks so their YAML never ends up on a Basic card. */
export function stripOcclusionBlocks(content: string): string {
	return content.replace(OCCLUSION_FENCE_RE, "");
}

/** Random 8-hex-digit id for a new block. */
export function newOcclusionBlockId(): string {
	const bytes = new Uint8Array(4);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Text for a new, empty block (used by the insert command and the image context menu). */
export function newOcclusionBlockTemplate(image = ""): string {
	return "```anki-occlusion\n" + serializeOcclusionBlock({
		id: newOcclusionBlockId(),
		mode: DEFAULT_OCCLUSION_MODE,
		image,
		header: "",
		masks: [],
	}) + "\n```";
}

/** Anki writes coordinates as e.g. `.0288`: four decimals, no leading zero. */
function fmtAnkiCoord(n: number): string {
	const clamped = Math.min(1, Math.max(0, n));
	const s = clamped.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
	return s.startsWith("0.") ? s.slice(1) : s;
}

/**
 * Value for the `Occlusion` field of Anki's built-in Image Occlusion note type.
 * One cloze per mask; the cloze number is the mask id, so each mask keeps its own card
 * (and scheduling) across edits.
 */
export function buildOcclusionFieldValue(masks: OcclusionMask[], mode: OcclusionMode): string {
	const oi = mode === "hide-all" ? 1 : 0;
	return masks
		.map(
			(m) =>
				`{{c${m.id}::image-occlusion:rect:left=${fmtAnkiCoord(m.x)}:top=${fmtAnkiCoord(m.y)}` +
				`:width=${fmtAnkiCoord(m.width)}:height=${fmtAnkiCoord(m.height)}:oi=${oi}}}`
		)
		.join("<br>");
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Numbered list of mask labels for the `Back Extra` field (empty when no mask has a label). */
export function buildOcclusionBackExtra(masks: OcclusionMask[]): string {
	const labelled = masks.filter((m) => m.label.trim() !== "");
	if (labelled.length === 0) return "";
	return "<ol>" + labelled.map((m) => `<li value="${m.id}">${escapeHtml(m.label.trim())}</li>`).join("") + "</ol>";
}
