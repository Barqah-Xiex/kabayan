---
name: dokumen
description: Membuat file dokumen asli yang bisa didownload user - Word (.docx), Excel (.xlsx), PDF, CSV, Markdown, HTML - via tool create_document. Pakai untuk laporan, skripsi, tabel data, pengumuman, atau file apapun yang user minta "buatkan dokumen/file".
---
# Document Skill

Use the `create_document` tool to produce REAL files the user can download. Never paste a whole document into chat when the user wants a file - create the file instead.

## Formats

- **docx** - Microsoft Word. `content` = markdown (headings `#`, paragraphs, `**bold**`, `*italic*`, `` `code` ``, `-` bullets, `1.` numbered lists, `| tables |`, ` ``` ` code blocks, `---` page break). `title` = document title.
- **xlsx** - Microsoft Excel. Prefer `sheets`: `[{"name":"Data","rows":[["Nama","Nilai"],["Andi",90]]}]` - first row is the header, numbers stay numeric. Or `content` = CSV text for a single sheet.
- **pdf** - PDF (A4, latin text only - avoid emoji/non-latin chars). Same markdown as docx.
- **csv / md / txt / html** - `content` = raw text, written as-is.

## Rules

1. Put the FULL document in ONE create_document call. For long documents (skripsi, laporan), split into multiple files (per chapter) ONLY if the user asks - otherwise one file is better.
2. After the tool returns, tell the user the filename is ready to download (a download card appears in chat automatically).
3. For thesis/report work, load the `skripsi` skill too if the task is academic writing.
4. If the user wants edits to a generated file, regenerate it with the corrected full content - there is no partial-edit tool for binary docs.
