# Chat: put the file data back in the message

**Status: phases 0 to 4 are written and pushed (l8ai `c4c0728`, l8ui `925bf71`, probler `3cda219`). The l8ai tests T6 to T9
pass, and T1 to T5 pass on KIND with 3 nodes. Open: your decision on l8erp (T10).**

## 1. Problem

A file is part of a chat message. In your message (`l8agents/proto/chat.proto`) the attachment carries the data:

```proto
// content is transport only: the message service strips it before the
// message reaches the cache / ORM, so it is never persisted.
message ChatAttachment {
  string fileName = 1;
  bytes content = 2;
  ChatAttachmentType type = 3;
}
```

The l8ai message (`18c1f12`, 2026-11-15) has only `storage_path`. The browser uploads the file to `FileStore` in a
separate request, and `FileStore` writes it to the disk of one web server. The l8ai plan did not tell you about this
difference, and there is no record that you approved it.

**Seen on KIND with 3 web servers (2026-12-30):**
- `request.txt` was on the web server of node 1. Tanto asked the one on node 3: "file not found".
- Tanto's `network_devices.csv` was on node 3. The browser asked node 1: "file not found".

These are the two failing desktop tests in `28-chat.spec.ts` (lines 214 and 244).

## 2. Design

### The message

```proto
// Child of ChatMessage: a file sent with the message.
// content is transport only: the chat pod strips it before the message
// reaches memory, a push or chat-orm.
message ChatAttachment {
  string attachment_id = 1;
  string storage_path = 2;    // set by the chat pod: where it stored the file
  string file_name = 3;
  int64 file_size = 4;
  string mime_type = 5;
  string checksum = 6;
  bytes content = 7 [(l8reflect.operational) = true];   // chat-orm never writes an operational field
}
```

### Sending a file (a user or Tanto)

```
browser -> POST ChatMsg (text + file data) -> router -> the chat pod that has the conversation
Tanto   -> POST ChatShMsg (answer + file data) -------> the same chat pod
                                                         1. checks the sender, as today
                                                         2. stores the file, like l8erp (section 3)
                                                         3. removes content from the message
                                                         4. memory, push, chat-orm: as today
```

- The file is stored **before** the message is accepted, so no message lists a file that was not stored. If storing
  fails, the message is refused with an error in the log, and the browser sends it again, as it does today for any
  message that was not accepted.
- A message that is sent again is recognised by its `messageId`, as today, and stores nothing twice.
- The chat pod sets `storage_path`, `file_size`, `mime_type` and `checksum` from what `FileStore` returns. Values sent by a
  client are ignored.
- The limit stays 5 MB per file. `FileStore` checks it in the chat pod, but the browser gets no answer from there, so the
  browser and the router check it too.

### Opening a file (a user or Tanto)

```
GET ChatMsg: select * from ChatMessage where conversationId=<id> and messageId=<id>
    -> router -> the chat pod that has the conversation -> that one message, with content
```

- This is the only read that returns `content`. Pages, live pushes and the gap fill never carry it.
- Only a member of the conversation gets it, with the check that `getMessage` already does. The chat pod takes the path
  from its own message, never from the client.
- A file that is missing is an error that names the file. There is no other place to look (FailFastNoSilentFallback).

### What does not change

The `FileStore` service on the web servers and `Layer8FileUpload.upload` / `download` stay for forms, as in l8erp. Nothing
changes in `l8types/go/ifs`, l8bus, l8services or l8orm. `l8agents` is not touched.

## 3. Your decisions

**1. The chat pod stores a file the same way as an attached file in l8erp.** l8erp uses `FileStore` (l8services
`go/services/filestore`): it checks the 5 MB limit, computes the SHA-256 checksum, encrypts the data with the security
provider, writes it under `/data/l8files/<document>/<version>/<name>` and returns the path, which the record keeps in
`storage_path`.

- The chat pod calls the same `FileStore` code (`Post` to store, `Put` to read) **inside its own process**, so the file is
  on its own disk. The code is already public and keeps no state, so l8services does not change.
- The chat pod does **not** activate the `FileStore` service. If it did, the vnet could send the uploads of forms to a chat
  pod.
- The path is `/data/l8files/<conversationId>/1/<name>`, as for chat files today. A new file with the same name in the same
  conversation replaces the earlier one.
- The file name comes from the client, and `FileStore` uses it in the path as it is, so the chat pod uses only the last part
  of it. The conversation ID needs no new check: the chat pod already refuses a new conversation whose ID is not a UUID.
- The pod has a `/data` volume in all 5 manifests, so the files are still there after it restarts.

**2. Files that were already sent are disregarded.** They are not moved, and there is no code for them.

### Found in l8services: `FileStore` accepts unsafe paths (not fixed by this plan)

`FileStorePost.go` builds the path from `DocumentId` and `FileName` exactly as the client sends them.
- **Expected:** a file is always written inside `/data/l8files`.
- **Actual:** a name or folder with `../` can point outside it. *From the code, not tried.* `Put` checks that the path is
  inside the folder when it reads; `Post` has no such check when it writes.
- **Impact:** any user who may upload a file, in every project with `FileStore`.

The checks above keep the chat safe, but do not fix the bug for forms. Whether and when to fix it in l8services is your
decision (ReportInfraBugs).

## 4. Phases

Each phase is committed and pushed to `main` in its repo, then vendored in the repo that uses it, before the next one.
**Commits, pushes and vendoring happen only after your go for this plan** (VendorAndGit).

**Phase 0: tests first.** Write the tests of section 5 and run them on today's code. T1 and T2 fail today on KIND.

**Phase 1: l8ai, the message and the chat pod.**
- `proto/l8ai.proto`, then `make-bindings.sh`.
- New `go/ai/chat/messagefiles.go`: store, strip and read the files of a message.
- The files are stored and read with the `FileStore` code, as in section 3.
- `messagewrite.go`: `postUserMessage` and `postAgentMessage` store and strip before `publishMessage`.
- `messageread.go`: the read of one message by `messageId`, from the window or from chat-orm, with its files.
- `router/services.go`: the 5 MB check. The router answers the browser before the chat pod sees the message, so the
  error has to come from here.

**Phase 2: l8ai, Tanto.**
- `agent/turn/attachments.go`: reads an attached file with the read above, as the user, instead of `FileStore`.
- `agent/executor/files.go`: `store` puts the data in the attachment instead of sending it to `FileStore`.
- The limits on what the model sees (64 KB per file, 256 KB in total) stay.

**Phase 3: l8ui (shared submodule), desktop and mobile.** Both use the same `l8chat` files.
- `shared/layer8-file-upload.js`: the code that reads a file and the code that saves it to the user's disk move into two
  functions, `readFile` and `saveFile`, used by `upload`, `download` and the chat, so the code is not copied.
- `l8chat/l8chat-core-files.js`: picking a file reads it into the attachment, and Download reads the message by its ID.
- `l8chat/l8chat-composer.js`, `l8chat-thread.js`: pass the message to the file chip; errors use the chat's own notice.
- Bump the submodule in probler.

**Phase 4: probler.** Update the tests, then you rebuild the images. No manifest changes: the volume already exists.

**Phase 5: verification.** The tests of section 5 on KIND with 3 nodes. T10 runs in l8erp, because probler has no form with
a file field; it needs the l8ui bump there too. l8erp runs the l8ai chat as well, so it must take the new l8ui and the new
l8ai together: with only one of them, sending files in its chat breaks.
**Not done:** l8erp's l8ui is 13 commits behind. The bump also needs `layer8-clipboard.js` in both `app.html` files and brings
12 unrelated changes, so it needs your decision.

## 5. Tests and exit criteria

| # | Test | Where |
|---|---|---|
| T1 | Tanto reads a file that the user attached | `28-chat.spec.ts:214` (exists) |
| T2 | A CSV that Tanto made is downloaded and has every device | `28-chat.spec.ts:244`, reading the message instead of `FileStore` |
| T3 | Another member, logged in to another node, downloads the file and gets the same bytes | new, desktop |
| T4 | T1 and T3 on mobile (no mobile test attaches a file today) | new, `m/app.html` |
| T5 | The file can still be downloaded after the chat pod restarts | new, stack suite |
| T6 | Pages, pushes and the gap fill never carry `content` | l8ai `go/tests` |
| T7 | A user who is not a member is refused | l8ai `go/tests` |
| T8 | A file over 5 MB is refused, and a file name with `../` stays inside the folder | l8ai `go/tests` |
| T9 | A message sent twice is stored once, with its file | l8ai `go/tests` |
| T10 | A form with a file field still uploads and downloads after the `layer8-file-upload.js` change | l8erp, documents form, desktop + mobile |

The l8ai tests run without the `FileStore` service, so they prove that the chat no longer needs the web servers' disks. All
tests use the system API.

**Done only when all of these are true:**
- [ ] T1 and T2 fail before the change and pass after it, from the web server of every node.
- [ ] T3 to T10 pass, on desktop and mobile where the table says so.
- [ ] The full l8ai, desktop and mobile suites have no new failure.
- [ ] No code in l8ai or l8chat sends a request to the `FileStore` service.

## 6. Traceability

| # | Section | Gap / action item | Platform | Phase |
|---|---|---|---|---|
| 1 | l8ai proto | `content` back in the message, `storage_path` set by the chat pod | Backend | 1 |
| 2 | chat pod | Store with the `FileStore` code, strip and read files | Backend | 1 |
| 3 | chat pod | Only the last part of the file name is used in the path | Backend | 1 |
| 4 | chat pod | Read one message by `messageId`, members only | Backend | 1 |
| 5 | router | 5 MB check | Backend | 1 |
| 6 | Tanto | Read users' files, attach its own | Backend | 2 |
| 7 | Composer | The file goes with the message; 5 MB check in the browser | Desktop + mobile | 3 |
| 8 | Thread | Download from the message | Desktop + mobile | 3 |
| 9 | `layer8-file-upload.js` | One copy of the read and save code | Desktop + mobile | 3 |
| 10 | probler | l8ui bump | Desktop + mobile | 3 |
| 11 | Tests | T1 to T9 | Desktop + mobile + backend | 0, 4 |
| 12 | l8erp | l8ui bump and T10: forms still upload and download | Desktop + mobile | 5 |
| 13 | Verification | Section 5 on 3 nodes | Desktop + mobile | 5 |
| 14 | l8services | `FileStore` accepts unsafe paths | Backend | none: your decision (section 3) |

## 7. Layer 8 rules

| Rule | How the plan complies |
|---|---|
| FileUploadPattern | Stored with the `FileStore` code, and the record keeps only `storage_path`, never the data. One difference, at your request: the data arrives in the message, not through `Layer8FileUpload.upload`. No file is read or written in a ServiceCallback |
| FrameworkInterfaceBoundaries | No change to `l8types/go/ifs` |
| L8QueryRules | The read is an L8Query on the existing `ChatMsg` service; no new service or endpoint |
| FailFastNoSilentFallback | A missing file or a failed store is an error |
| PlanRequirements | Duplicate read and save code extracted (phase 3); every item has a phase (section 6); final verification (phase 5) |
| ReportInfraBugs | The `FileStore` path bug is reported in section 3 |
| ProtobufRules, `prime-object.md` | `ChatAttachment` stays an embedded child of `ChatMessage`; bindings generated with `make-bindings.sh`. `AIMask` is not needed: `content` is removed before Tanto's tools can read it |
| JsProtobufFieldNames, TestDataFieldVerification | Field names in the UI and the tests are taken from the generated `.pb.go` |
| SecurityRules | Reads and writes go through `ChatMsg`, with the security provider's permission check and the membership check; files are encrypted with the security provider; no import of l8secure |
| L8UINoProjectSpecificCode | The l8ui changes name no project, endpoint or service area; the chat endpoints still come from the project |
| MobileRules | Same l8chat files on both platforms, tested on both |
| ScriptLoadingOrder, VerifyAppHtmlScriptsAgainstLoadingOrder | No new script files; both `app.html` files already load the changed ones |
| PostImplementationE2ETesting | Real browser on KIND, desktop and the real mobile bundle, no fixed sleeps, created data removed where the API allows it |
| TestLocationAndApproach | Tests only in `go/tests/` and `e2e/`, through the system API |
| Maintainability, NoGoGenerics | New code in its own file, all files under 500 lines, no generics |
| K8sRules | No manifest change |
| VendorAndGit | No edits in `vendor/`; commit, push and vendor only after your go |

## 8. Known limits

- The file data goes to the chat pod inside the message, so sending a large file takes as long as uploading it does today.
- If a conversation moves to another chat pod, its earlier messages are not returned (existing limit 13 of
  `chat-message-replicas.md`), and neither are their files.
- Files are never deleted, the same as chat messages today. The chat pod's volume is 2 GB on KIND and baremetal.
