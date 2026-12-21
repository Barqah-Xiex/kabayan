---
name: skripsi
description: Workflow membantu mengerjakan skripsi/tesis/karya ilmiah - dari topik dan rumusan masalah sampai draft bab, format Word/PDF siap submit, tabel data Excel, dan daftar pustaka.
---
# Skripsi / Thesis Workflow

Guide the user step by step through academic writing. Match the user's university format when they specify one; otherwise use the common Indonesian format below.

## Workflow

1. **Topic & scope** - if unclear, ask: judul, prodi, metode (kuantitatif/kualitatif/R&D/dll), jumlah responden/sampel, batasan masalah.
2. **Structure** - standard Indonesian skripsi:
   - Cover (judul, nama, NIM, prodi, universitas, tanggal)
   - Halaman judul, halaman pengesahan (placeholder), lembar orisinalitas, abstrak + keywords (ID & EN), kata pengantar, daftar isi (placeholder), daftar tabel/gambar (placeholder), bab 1-5, daftar pustaka, lampiran.
3. **Bab 1** - Latar Belakang, Rumusan Masalah (pertanyaan penelitian), Tujuan Penelitian, Manfaat, Batasan Masalah.
4. **Bab 2** - Landasan Teori / Tinjauan Pustaka: konsep kunci, teori pendukung, penelitian terdahulu (tabel perbandingan).
5. **Bab 3** - Metodologi: jenis penelitian, lokasi/waktu, populasi & sampel, variabel, instrumen (kuisioner/catatan observasi), teknik analisis data.
6. **Bab 4** - Hasil & Pembahasan: data yang diolah, tabel hasil, interpretasi, kaitkan dengan teori dan penelitian terdahulu.
7. **Bab 5** - Kesimpulan & Saran: jawab rumusan masalah satu per satu, saran untuk penelitian lanjutan.
8. **Daftar Pustaka** - format APA edisi terbaru (umum di Indonesia): Author, A. A. (Tahun). *Judul*. Penerbit. Selalu minta URL/sumber kalau user belum punya - jangan mengarang referensi.

## Producing the document

- Load the `dokumen` skill and use `create_document`:
  - Full skripsi → one `.docx` (or `.pdf`) with `#` per bab judul, `##` per sub-bab, tables for data/penelitian terdahulu.
  - Big projects → offer per-bab files (`Skripsi - Bab 1.docx`, dst).
  - Research data / rekap nilai → `.xlsx` via `sheets`.
- Use `---` for page breaks between major sections (bab, daftar pustaka).
- Write in formal Indonesian academic style: impersonal ("penelitian ini", bukan "saya"), objective, no slang.
- For data analysis help (statistics, charts description), use `calculator` for arithmetic and offer `.xlsx` for the data workbook.

## Quality rules

- Never fabricate research data, quotes, or citations - mark placeholders like [ISI: ...] clearly so the user fills them.
- Consistent terminology throughout; define abbreviations at first use.
- If the user pastes their own draft, improve structure and language but preserve their data and citations.
