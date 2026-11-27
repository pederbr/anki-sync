import type { App, TFile, Vault } from "obsidian";
import type { PluginSettings, SyncState } from "./settings";
import { parseExcludedFolders, parseGlobalTags } from "./settings";
import * as anki from "./ankiClient";
import { indexImageFiles, isMarkdownFileInSyncScope, listMarkdownFiles } from "./vaultScanner";
import { extractCardsFromFile, resolveImagePath, type Card, type ImageResolveContext } from "./parser";
import {
	buildOcclusionBackExtra,
	buildOcclusionFieldValue,
	extractOcclusionBlocksFromContent,
	newOcclusionBlockId,
	serializeOcclusionBlock,
	type OcclusionBlock,
} from "./imageOcclusionParser";
import { SyncDebugLogger, truncateOneLine } from "./syncDebugLog";
import { ankiDeckNameForMarkdownFile, ankiDeckRootForManagedNotes } from "./deckPath";

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		const byte = bytes[i]!;
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

export type LogLevel = "info" | "warn" | "error";

export interface SyncEvent {
	level: LogLevel;
	message: string;
}

export interface SyncProgress {
	processedFiles: number;
	totalFiles: number;
	currentFile: string | null;
}

export interface SyncResult {
	totalCards: number;
	syncedCards: number;
	skippedCards: number;
	failedCards: number;
	nextState: SyncState;
}

function hashText(input: string): string {
	let hash = 2166136261;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

function cardStateKey(deckName: string, front: string): string {
	return `${deckName}\u241f${front}`;
}

function occlusionStateKey(deckName: string, blockId: string): string {
	return cardStateKey(deckName, `anki-io:${blockId}`);
}

interface MutableCardState {
	nextCardHashes: Record<string, string>;
	nextCardNoteIds: Record<string, number>;
	keptIds: Set<number>;
	nextSuspendedOrds: Record<string, number[]>;
}

type StoreMedia = (file: TFile) => Promise<string>;

/** Uploads a vault file to Anki media once per sync run; returns the name Anki stored it under. */
function makeStoreMedia(vault: Vault, auth: anki.AnkiConnectAuth, uploadedMedia: Map<string, string>): StoreMedia {
	return async (mediaFile: TFile): Promise<string> => {
		const canonical = mediaFile.name.normalize("NFC");
		const known = uploadedMedia.get(canonical);
		if (known != null) return known;
		const data = await vault.readBinary(mediaFile);
		const stored = await anki.storeMediaFile(auth, canonical, arrayBufferToBase64(data));
		uploadedMedia.set(canonical, stored);
		return stored;
	};
}

function escapeHtmlAttr(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Parse the occlusion blocks in a file and give every block a stable id.
 * Blocks without an id (or with an id already used elsewhere in this run, e.g. a copy-pasted
 * block) get a new one, which is written back into the note. A block whose new id could not be
 * written (the file changed meanwhile) is left out of this run so it never gets a throwaway note.
 */
async function ensureOcclusionBlockIds(
	vault: Vault,
	file: TFile,
	content: string,
	seenIds: Set<string>,
	log: (level: LogLevel, message: string) => void
): Promise<OcclusionBlock[]> {
	const blocks = extractOcclusionBlocksFromContent(content, file.path);
	const pending: { block: OcclusionBlock; from: string; to: string }[] = [];
	for (const block of blocks) {
		if (block.id && !seenIds.has(block.id)) {
			seenIds.add(block.id);
			continue;
		}
		const id = newOcclusionBlockId();
		const to = "```anki-occlusion\n" + serializeOcclusionBlock({ ...block, id }) + "\n```";
		pending.push({ block, from: block.fullMatch, to });
		block.id = id;
		seenIds.add(id);
	}
	if (pending.length === 0) return blocks;

	const written = new Set<OcclusionBlock>();
	await vault.process(file, (data) => {
		let out = data;
		for (const p of pending) {
			if (out.includes(p.from)) {
				out = out.replace(p.from, () => p.to);
				written.add(p.block);
			}
		}
		return out;
	});
	const failed = pending.filter((p) => !written.has(p.block));
	if (written.size > 0) log("info", `${file.path}: added an id to ${written.size} occlusion block(s).`);
	if (failed.length > 0) {
		log("warn", `${file.path}: could not save an id for ${failed.length} occlusion block(s); they sync next time.`);
	}
	return blocks.filter((b) => !failed.some((p) => p.block === b));
}

/** State keys for blocks that produce a note (blocks with at least one mask). */
function occlusionKeysFor(deckName: string, blocks: OcclusionBlock[]): string[] {
	return blocks.filter((b) => b.masks.length > 0).map((b) => occlusionStateKey(deckName, b.id));
}

/** Sync every occlusion block of one file as a note of Anki's built-in Image Occlusion type. */
async function processOcclusionBlocks(
	file: TFile,
	blocks: OcclusionBlock[],
	deckName: string,
	tags: string[],
	settings: PluginSettings,
	app: App,
	imageIndex: Map<string, TFile>,
	storeMedia: StoreMedia,
	previousState: SyncState,
	mutable: MutableCardState,
	auth: anki.AnkiConnectAuth,
	modelChecked: { value: boolean },
	debugLog: SyncDebugLogger | null,
	log: (level: LogLevel, message: string) => void
): Promise<{ fileKeys: string[]; total: number; synced: number; skipped: number; failed: number }> {
	const result = { fileKeys: [] as string[], total: 0, synced: 0, skipped: 0, failed: 0 };
	const modelName = settings.imageOcclusionModel.trim() || "Image Occlusion";
	const imageCtx: ImageResolveContext = {
		vault: app.vault,
		metadataCache: app.metadataCache,
		sourcePath: file.path,
		imageIndex,
		attachmentsFolderName: settings.attachmentsFolderName,
	};
	const prevSuspended = previousState.occlusionSuspendedOrds ?? {};

	for (const block of blocks) {
		if (block.masks.length === 0) continue;
		const key = occlusionStateKey(deckName, block.id);
		const prevId = previousState.cardNoteIds[key];
		result.fileKeys.push(key);
		result.total++;

		/** On failure keep the existing note (no hash, so the next run retries). */
		const keepPrevious = () => {
			if (typeof prevId === "number" && prevId > 0) {
				mutable.keptIds.add(prevId);
				mutable.nextCardNoteIds[key] = prevId;
				const ords = prevSuspended[key];
				if (ords) mutable.nextSuspendedOrds[key] = ords;
				else delete mutable.nextSuspendedOrds[key];
			}
		};

		try {
			const imgFile = resolveImagePath(block.image, imageCtx);
			if (!imgFile) throw new Error(`image not found: "${block.image}"`);
			const imageName = await storeMedia(imgFile);
			const fields: anki.ImageOcclusionFields = {
				Occlusion: buildOcclusionFieldValue(block.masks, block.mode),
				Image: `<img src="${escapeHtmlAttr(imageName)}">`,
				Header: block.header,
				"Back Extra": buildOcclusionBackExtra(block.masks),
			};
			const hash = hashText(`${modelName}\n${deckName}\n${block.id}\n${JSON.stringify(fields)}\n${tags.join(" ")}`);

			if (previousState.cardHashes[key] === hash && typeof prevId === "number" && prevId > 0) {
				const alive = await anki.noteIdsStillInAnki(auth, [prevId]);
				if (alive.has(prevId)) {
					keepPrevious();
					mutable.nextCardHashes[key] = hash;
					result.skipped++;
					await debugLog?.line(`OCCLUSION ${file.path} id=${block.id} SKIP_UNCHANGED noteId=${prevId}`);
					continue;
				}
			}

			if (!modelChecked.value) {
				await anki.ensureModelExists(auth, modelName);
				modelChecked.value = true;
			}
			const nid = await anki.upsertImageOcclusionNote(auth, modelName, block.id, deckName, fields, tags);
			const activeOrds = new Set(block.masks.map((m) => m.id - 1));
			const suspended = await anki.reconcileOcclusionCards(auth, nid, deckName, activeOrds, prevSuspended[key] ?? []);

			mutable.keptIds.add(nid);
			mutable.nextCardHashes[key] = hash;
			mutable.nextCardNoteIds[key] = nid;
			if (suspended.length > 0) mutable.nextSuspendedOrds[key] = suspended;
			else delete mutable.nextSuspendedOrds[key];
			result.synced++;
			await debugLog?.line(
				`OCCLUSION ${file.path} id=${block.id} OK noteId=${nid} masks=${block.masks.length} suspended=${suspended.join(",")}`
			);
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : String(e);
			keepPrevious();
			result.failed++;
			log("error", `${file.path}: occlusion block ${block.id}: ${msg}`);
			await debugLog?.line(`OCCLUSION ${file.path} id=${block.id} ERROR :: ${msg}`);
		}
	}
	return result;
}

async function removeCardKeysFromAnkiAndState(
	auth: anki.AnkiConnectAuth,
	keys: string[],
	state: SyncState
): Promise<void> {
	if (keys.length === 0) return;
	const ids: number[] = [];
	for (const k of keys) {
		const id = state.cardNoteIds[k];
		if (typeof id === "number" && id > 0) ids.push(id);
	}
	await anki.deleteNotesByIds(auth, ids);
	for (const k of keys) {
		delete state.cardHashes[k];
		delete state.cardNoteIds[k];
		if (state.occlusionSuspendedOrds) delete state.occlusionSuspendedOrds[k];
	}
}

async function processMarkdownFile(
	file: TFile,
	settings: PluginSettings,
	app: App,
	vault: Vault,
	previousState: SyncState,
	mutable: MutableCardState,
	auth: anki.AnkiConnectAuth,
	config: anki.AnkiClientConfig,
	globalTagsList: string[],
	imageIndex: Map<string, TFile>,
	storeMedia: StoreMedia,
	occlusionIds: Set<string>,
	modelChecked: { value: boolean },
	debugLog: SyncDebugLogger | null,
	onLog: (level: LogLevel, message: string) => void,
	options?: { preReadContent?: string; preExtractedCards?: Card[]; occlusionBlocks?: OcclusionBlock[] }
): Promise<{
	fileKeys: string[];
	totalCards: number;
	syncedCards: number;
	skippedCards: number;
	failedCards: number;
}> {
	const log = onLog;
	const deckName = ankiDeckNameForMarkdownFile(vault, file, settings.defaultBasicDeckPrefix);
	const fileTag = file.basename.replace(/\s/g, "_");
	const tags = [...globalTagsList, fileTag];

	log("info", `File: ${file.path} → Deck: ${deckName}`);

	let cards: Card[];
	let content: string | null = options?.preReadContent ?? null;

	if (options?.preExtractedCards) {
		cards = options.preExtractedCards;
	} else {
		try {
			content ??= await vault.read(file);
		} catch (e: unknown) {
			const message = e instanceof Error ? e.message : String(e);
			log("error", `Could not read ${file.path}: ${message}`);
			return { fileKeys: [], totalCards: 0, syncedCards: 0, skippedCards: 0, failedCards: 0 };
		}

		const extractOptions = {
			sectionHeadingLevel: settings.sectionHeadingLevel,
			createIntroCard: settings.createIntroCard,
		};

		const imageCtx: ImageResolveContext = {
			vault,
			metadataCache: app.metadataCache,
			sourcePath: file.path,
			imageIndex,
			attachmentsFolderName: settings.attachmentsFolderName,
		};

		cards = await extractCardsFromFile(content, file, extractOptions, imageCtx, storeMedia);
	}

	await debugLog?.line(`FILE ${file.path} extractedCards=${cards.length} deck=${deckName}`);

	const candidateSkipNoteIds: number[] = [];
	for (let i = 0; i < cards.length; i++) {
		const c = cards[i]!;
		const k = cardStateKey(deckName, c.front);
		const h = hashText(`${deckName}\n${c.front}\n${c.back}\n${tags.join(" ")}`);
		const prevH = previousState.cardHashes[k];
		const prevId = previousState.cardNoteIds[k];
		if (prevH === h && typeof prevId === "number" && prevId > 0) {
			candidateSkipNoteIds.push(prevId);
		}
	}
	const uniqueSkipIds = [...new Set(candidateSkipNoteIds)];
	let notesStillInAnki: Set<number> = new Set();
	if (uniqueSkipIds.length > 0) {
		notesStillInAnki = await anki.noteIdsStillInAnki(auth, uniqueSkipIds);
	}

	const fileKeys: string[] = [];
	let totalCards = 0;
	let syncedCards = 0;
	let skippedCards = 0;
	let failedCards = 0;

	for (let cardIndex = 0; cardIndex < cards.length; cardIndex++) {
		const card = cards[cardIndex]!;
		totalCards++;
		const key = cardStateKey(deckName, card.front);
		fileKeys.push(key);
		const cardHash = hashText(`${deckName}\n${card.front}\n${card.back}\n${tags.join(" ")}`);
		const previousHash = previousState.cardHashes[key];
		const previousNoteId = previousState.cardNoteIds[key];
		const frontPreview = truncateOneLine(card.front, 100);
		if (previousHash === cardHash && typeof previousNoteId === "number" && previousNoteId > 0) {
			if (notesStillInAnki.has(previousNoteId)) {
				mutable.keptIds.add(previousNoteId);
				mutable.nextCardHashes[key] = cardHash;
				mutable.nextCardNoteIds[key] = previousNoteId;
				skippedCards++;
				await debugLog?.line(
					`CARD ${file.path} #${cardIndex + 1}/${cards.length} SKIP_UNCHANGED noteId=${previousNoteId} front=${JSON.stringify(frontPreview)}`
				);
				continue;
			}
			await debugLog?.line(
				`CARD ${file.path} #${cardIndex + 1}/${cards.length} RESYNC noteId=${previousNoteId} missing in Anki front=${JSON.stringify(frontPreview)}`
			);
		}

		let nid = -1;
		try {
			if (settings.cardUpdateMode === "replace") {
				nid = await anki.upsertBasic(config, card.front, card.back, deckName, tags);
			} else {
				nid = await anki.appendBasic(config, card.front, card.back, deckName, tags);
				if (nid <= 0) {
					const existingId = await anki.findExistingNote(auth, deckName, card.front);
					nid = existingId ?? -1;
				}
			}
		} catch (e: unknown) {
			failedCards++;
			const msg = e instanceof Error ? e.message : String(e);
			await debugLog?.line(
				`CARD ${file.path} #${cardIndex + 1}/${cards.length} ERROR_ANKI front=${JSON.stringify(frontPreview)} :: ${msg}`
			);
			log("error", `${file.path} card ${cardIndex + 1}: ${msg}`);
			continue;
		}

		if (nid > 0) {
			mutable.keptIds.add(nid);
			mutable.nextCardHashes[key] = cardHash;
			mutable.nextCardNoteIds[key] = nid;
			syncedCards++;
			await debugLog?.line(
				`CARD ${file.path} #${cardIndex + 1}/${cards.length} OK noteId=${nid} front=${JSON.stringify(frontPreview)}`
			);
		} else {
			failedCards++;
			await debugLog?.line(
				`CARD ${file.path} #${cardIndex + 1}/${cards.length} FAIL_NO_NOTE_ID mode=${settings.cardUpdateMode} front=${JSON.stringify(frontPreview)}`
			);
			log(
				"warn",
				`Could not get Anki note id for ${file.path} (card ${cardIndex + 1}); see debug log for detail.`
			);
		}
	}

	let occlusionBlocks = options?.occlusionBlocks;
	if (occlusionBlocks == null && content != null) {
		occlusionBlocks = await ensureOcclusionBlockIds(vault, file, content, occlusionIds, log);
	}
	if (occlusionBlocks && occlusionBlocks.length > 0) {
		const occ = await processOcclusionBlocks(
			file, occlusionBlocks, deckName, tags, settings, app, imageIndex, storeMedia,
			previousState, mutable, auth, modelChecked, debugLog, log
		);
		fileKeys.push(...occ.fileKeys);
		totalCards += occ.total;
		syncedCards += occ.synced;
		skippedCards += occ.skipped;
		failedCards += occ.failed;
	}

	return { fileKeys, totalCards, syncedCards, skippedCards, failedCards };
}

export async function runFullSync(
	settings: PluginSettings,
	app: App,
	previousState: SyncState,
	onEvent: (event: SyncEvent) => void,
	onProgress?: (progress: SyncProgress) => void
): Promise<SyncResult> {
	const vault = app.vault;
	const log = (level: LogLevel, message: string) => onEvent({ level, message });

	const conn = await anki.ensureAnkiConnectReady(
		settings.ankiConnectUrl,
		settings.ankiConnectApiKey
	);
	const debugLog = SyncDebugLogger.fromSettings(vault, settings);

	if (!conn.ok) {
		log("error", conn.message);
		await debugLog?.line(`CONNECT_FAILED ${conn.message}`);
		return { totalCards: 0, syncedCards: 0, skippedCards: 0, failedCards: 0, nextState: previousState };
	}

	const excludedFolders = parseExcludedFolders(settings.excludedFolderNames);
	const globalTagsList = parseGlobalTags(settings.globalTags);
	if (settings.deleteRemovedNotes && globalTagsList.length === 0) {
		log("warn", "Global tags are empty; deletion of removed notes will be skipped.");
	}

	const config: anki.AnkiClientConfig = {
		baseUrl: settings.ankiConnectUrl.trim(),
		apiKey: settings.ankiConnectApiKey,
		basicModel: settings.basicModel,
	};
	const auth: anki.AnkiConnectAuth = {
		baseUrl: config.baseUrl,
		apiKey: config.apiKey,
	};

	const imageIndex = indexImageFiles(vault, settings.vaultRootSubpath, excludedFolders);
	log("info", `Indexed ${imageIndex.size} image files.`);

	const mdFiles = listMarkdownFiles(vault, settings.vaultRootSubpath, excludedFolders);
	log("info", `Found ${mdFiles.length} markdown files to sync.`);
	await debugLog?.writeSessionHeader(settings, mdFiles.length);
	onProgress?.({ processedFiles: 0, totalFiles: mdFiles.length, currentFile: null });

	const keptIds = new Set<number>();
	const nextCardHashes: Record<string, string> = {};
	const nextCardNoteIds: Record<string, number> = {};
	const nextFileCardKeys: Record<string, string[]> = {};
	let totalCards = 0;
	let syncedCards = 0;
	let skippedCards = 0;
	let failedCards = 0;

	const nextSuspendedOrds: Record<string, number[]> = {};
	const mutable: MutableCardState = { nextCardHashes, nextCardNoteIds, keptIds, nextSuspendedOrds };
	const storeMedia = makeStoreMedia(vault, auth, new Map());
	const occlusionIds = new Set<string>();
	const modelChecked = { value: false };

	for (let fileIndex = 0; fileIndex < mdFiles.length; fileIndex++) {
		const file = mdFiles[fileIndex]!;
		const perFile = await processMarkdownFile(
			file,
			settings,
			app,
			vault,
			previousState,
			mutable,
			auth,
			config,
			globalTagsList,
			imageIndex,
			storeMedia,
			occlusionIds,
			modelChecked,
			debugLog,
			(level, message) => log(level, message)
		);
		nextFileCardKeys[file.path] = perFile.fileKeys;
		totalCards += perFile.totalCards;
		syncedCards += perFile.syncedCards;
		skippedCards += perFile.skippedCards;
		failedCards += perFile.failedCards;
		onProgress?.({
			processedFiles: fileIndex + 1,
			totalFiles: mdFiles.length,
			currentFile: file.path,
		});
	}

	if (settings.deleteRemovedNotes && globalTagsList.length > 0) {
		const deckRoot = ankiDeckRootForManagedNotes(vault, settings.defaultBasicDeckPrefix);
		const tag = globalTagsList[0]!;
		const deleted = await anki.deleteRemovedNotes(auth, keptIds, deckRoot, tag);
		if (deleted > 0) log("info", `Deleted ${deleted} notes no longer in vault.`);
	}

	log(
		"info",
		`Sync complete. Cards seen: ${totalCards}, synced: ${syncedCards}, unchanged: ${skippedCards}${
			failedCards > 0 ? `, failed: ${failedCards}` : ""
		}.`
	);
	await debugLog?.line(
		`======== sync session end: seen=${totalCards} synced=${syncedCards} unchanged=${skippedCards} failed=${failedCards} ========`
	);
	return {
		totalCards,
		syncedCards,
		skippedCards,
		failedCards,
		nextState: {
			cardHashes: nextCardHashes,
			cardNoteIds: nextCardNoteIds,
			fileCardKeys: nextFileCardKeys,
			occlusionSuspendedOrds: nextSuspendedOrds,
		},
	};
}

/**
 * Sync one markdown note to Anki without scanning the whole vault.
 * Updates {@link SyncState.fileCardKeys} for this path and removes Anki notes for cards no longer in the file.
 * Does not run vault-wide "delete removed notes" (that remains a full-sync responsibility).
 */
export async function runIncrementalFileSync(
	settings: PluginSettings,
	app: App,
	file: TFile,
	previousState: SyncState,
	onEvent: (event: SyncEvent) => void
): Promise<SyncResult> {
	const excludedFolders = parseExcludedFolders(settings.excludedFolderNames);
	if (!isMarkdownFileInSyncScope(file, settings.vaultRootSubpath, excludedFolders)) {
		return {
			totalCards: 0,
			syncedCards: 0,
			skippedCards: 0,
			failedCards: 0,
			nextState: previousState,
		};
	}

	const vault = app.vault;
	const log = (level: LogLevel, message: string) => onEvent({ level, message });

	const conn = await anki.ensureAnkiConnectReady(
		settings.ankiConnectUrl,
		settings.ankiConnectApiKey
	);
	const debugLog = SyncDebugLogger.fromSettings(vault, settings);

	if (!conn.ok) {
		log("error", conn.message);
		await debugLog?.line(`CONNECT_FAILED ${conn.message}`);
		return {
			totalCards: 0,
			syncedCards: 0,
			skippedCards: 0,
			failedCards: 0,
			nextState: previousState,
		};
	}

	const globalTagsList = parseGlobalTags(settings.globalTags);
	const config: anki.AnkiClientConfig = {
		baseUrl: settings.ankiConnectUrl.trim(),
		apiKey: settings.ankiConnectApiKey,
		basicModel: settings.basicModel,
	};
	const auth: anki.AnkiConnectAuth = {
		baseUrl: config.baseUrl,
		apiKey: config.apiKey,
	};

	const imageIndex = indexImageFiles(vault, settings.vaultRootSubpath, excludedFolders);
	const storeMedia = makeStoreMedia(vault, auth, new Map());

	const nextCardHashes = { ...previousState.cardHashes };
	const nextCardNoteIds = { ...previousState.cardNoteIds };
	const nextFileCardKeys = { ...previousState.fileCardKeys };
	const nextSuspendedOrds = { ...(previousState.occlusionSuspendedOrds ?? {}) };

	const workingState: SyncState = {
		cardHashes: nextCardHashes,
		cardNoteIds: nextCardNoteIds,
		fileCardKeys: nextFileCardKeys,
		occlusionSuspendedOrds: nextSuspendedOrds,
	};

	let content: string;
	try {
		content = await vault.read(file);
	} catch (e: unknown) {
		const message = e instanceof Error ? e.message : String(e);
		log("error", `Could not read ${file.path}: ${message}`);
		return {
			totalCards: 0,
			syncedCards: 0,
			skippedCards: 0,
			failedCards: 0,
			nextState: previousState,
		};
	}

	const extractOptions = {
		sectionHeadingLevel: settings.sectionHeadingLevel,
		createIntroCard: settings.createIntroCard,
	};
	const imageCtx: ImageResolveContext = {
		vault,
		metadataCache: app.metadataCache,
		sourcePath: file.path,
		imageIndex,
		attachmentsFolderName: settings.attachmentsFolderName,
	};

	const cards = await extractCardsFromFile(content, file, extractOptions, imageCtx, storeMedia);
	const occlusionBlocks = await ensureOcclusionBlockIds(vault, file, content, new Set(), log);

	const deckName = ankiDeckNameForMarkdownFile(vault, file, settings.defaultBasicDeckPrefix);
	const newKeySet = new Set(cards.map((c) => cardStateKey(deckName, c.front)));
	for (const k of occlusionKeysFor(deckName, occlusionBlocks)) newKeySet.add(k);

	const oldKeys = previousState.fileCardKeys[file.path] ?? [];
	const removedKeys = oldKeys.filter((k) => !newKeySet.has(k));
	if (removedKeys.length > 0) {
		await removeCardKeysFromAnkiAndState(auth, removedKeys, workingState);
	}

	const mutable: MutableCardState = {
		nextCardHashes,
		nextCardNoteIds,
		keptIds: new Set(),
		nextSuspendedOrds,
	};

	const perFile = await processMarkdownFile(
		file,
		settings,
		app,
		vault,
		workingState,
		mutable,
		auth,
		config,
		globalTagsList,
		imageIndex,
		storeMedia,
		new Set(),
		{ value: false },
		debugLog,
		(level, message) => log(level, message),
		{ preExtractedCards: cards, preReadContent: content, occlusionBlocks }
	);

	nextFileCardKeys[file.path] = perFile.fileKeys;

	log(
		"info",
		`Incremental sync (${file.path}): cards seen: ${perFile.totalCards}, synced: ${perFile.syncedCards}, unchanged: ${perFile.skippedCards}${
			perFile.failedCards > 0 ? `, failed: ${perFile.failedCards}` : ""
		}.`
	);

	return {
		totalCards: perFile.totalCards,
		syncedCards: perFile.syncedCards,
		skippedCards: perFile.skippedCards,
		failedCards: perFile.failedCards,
		nextState: {
			cardHashes: nextCardHashes,
			cardNoteIds: nextCardNoteIds,
			fileCardKeys: nextFileCardKeys,
			occlusionSuspendedOrds: nextSuspendedOrds,
		},
	};
}

/** Remove Anki notes and sync state for a markdown path that was deleted or moved away. */
export async function runCleanupDeletedMarkdownPath(
	settings: PluginSettings,
	app: App,
	deletedPath: string,
	previousState: SyncState,
	onEvent: (event: SyncEvent) => void
): Promise<SyncResult> {
	const keys = previousState.fileCardKeys[deletedPath];
	const nextFileCardKeys = { ...previousState.fileCardKeys };
	delete nextFileCardKeys[deletedPath];

	if (keys == null || keys.length === 0) {
		return {
			totalCards: 0,
			syncedCards: 0,
			skippedCards: 0,
			failedCards: 0,
			nextState: { ...previousState, fileCardKeys: nextFileCardKeys },
		};
	}

	const vault = app.vault;
	const log = (level: LogLevel, message: string) => onEvent({ level, message });

	const conn = await anki.ensureAnkiConnectReady(
		settings.ankiConnectUrl,
		settings.ankiConnectApiKey
	);
	const debugLog = SyncDebugLogger.fromSettings(vault, settings);

	if (!conn.ok) {
		log("error", conn.message);
		await debugLog?.line(`CONNECT_FAILED ${conn.message}`);
		return {
			totalCards: 0,
			syncedCards: 0,
			skippedCards: 0,
			failedCards: 0,
			nextState: previousState,
		};
	}

	const auth: anki.AnkiConnectAuth = {
		baseUrl: settings.ankiConnectUrl.trim(),
		apiKey: settings.ankiConnectApiKey,
	};

	const nextCardHashes = { ...previousState.cardHashes };
	const nextCardNoteIds = { ...previousState.cardNoteIds };
	const nextSuspendedOrds = { ...(previousState.occlusionSuspendedOrds ?? {}) };
	const workingState: SyncState = {
		cardHashes: nextCardHashes,
		cardNoteIds: nextCardNoteIds,
		fileCardKeys: nextFileCardKeys,
		occlusionSuspendedOrds: nextSuspendedOrds,
	};

	await removeCardKeysFromAnkiAndState(auth, keys, workingState);
	await debugLog?.line(`DELETED_PATH ${deletedPath} removedKeys=${keys.length}`);

	log("info", `Removed ${keys.length} card(s) from Anki for deleted file: ${deletedPath}`);

	return {
		totalCards: 0,
		syncedCards: 0,
		skippedCards: 0,
		failedCards: 0,
		nextState: {
			cardHashes: nextCardHashes,
			cardNoteIds: nextCardNoteIds,
			fileCardKeys: nextFileCardKeys,
			occlusionSuspendedOrds: nextSuspendedOrds,
		},
	};
}
