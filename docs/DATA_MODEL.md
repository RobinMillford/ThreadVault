# ThreadVault Data Model (`schemaVersion: "1.0.0"`)

Defined in [conversation.ts](file:///home/itsyamin/Codes/ThreadVault/src/core/models/conversation.ts) and validated via Zod in [schemas.ts](file:///home/itsyamin/Codes/ThreadVault/src/core/models/schemas.ts).

## Top-Level `Conversation`

| Field | Type | Description |
|---|---|---|
| `schemaVersion` | `string` | Current schema version (`"1.0.0"`). |
| `id` | `string` | Unique conversation identifier. |
| `platform` | `string` | Source platform (e.g. `"chatgpt"`, `"html-import"`, `"markdown-import"`). |
| `title` | `string` | Conversation title. |
| `createdAt` / `updatedAt` | `string?` | Normalized ISO-8601 UTC timestamps. |
| `sourceMetadata` | `Record<string, unknown>` | Preserved non-destructive source metadata. |
| `activeBranchId` | `string?` | ID of default/active root-to-leaf branch. |
| `messages` | `Message[]` | Ordered list of normalized messages. |
| `branches` | `Branch[]` | Reconstructed conversation branches. |
| `assets` | `Asset[]` | Manifest of referenced images and attachments. |
| `extraction` | `ExtractionReport?` | Acquisition route, completeness status, counts, and warnings. |

## `Message`

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Stable message identifier. |
| `parentId` / `childrenIds` | `string?` / `string[]?` | Tree relationships preserved from source. |
| `role` | `"user" \| "assistant" \| "other"` | Normalized participant role. |
| `authorRole` / `modelSlug` | `string?` | Original role (e.g., `tool`, `system`) and model identifier. |
| `timestamp` | `string?` | ISO-8601 timestamp if available. |
| `blocks` | `ContentBlock[]` | Structured content blocks (`paragraph`, `heading`, `code`, `math`, `list`, `blockquote`, `table`, `image`, `attachment`, `callout`, `thematic_break`, `unsupported`). |
| `citations` | `Citation[]` | Normalized source references & URLs. |
| `attachments` | `string[]` | Referenced `Asset.id` values. |
| `branchIds` | `string[]?` | Branches containing this message. |
| `orderIndex` | `number` | Zero-based deterministic ordering index. |
| `metadata` | `Record<string, unknown>` | Extra per-message metadata. |

## `ExportJob` & Checkpoints (`src/core/models/job.ts`)

- `ExportJob` tracks `stage`, `requestedFormats`, `settings`, `messagesDiscovered`, `messagesProcessed`, `assetsTotal`, `assetsProcessed`, `totalChunks`, `completedChunks`, `failedChunks`, `retryCount`, `generatedFiles`, `verification`, `warnings`, and `errorDetails`.
- `JobChunkRecord` persists per-chunk PDF bytes, page counts, heading offsets, and retry counters keyed by `${jobId}:${chunkIndex}` in IndexedDB.
