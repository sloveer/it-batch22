#!/usr/bin/env python3
"""Extract searchable text from a course's source files listed in data/files.json."""

from __future__ import annotations

import argparse
import io
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
FILES_JSON = ROOT / "data" / "files.json"
OUTPUT_DIR = Path(__file__).resolve().parent / "extracted"
MEDIA_EXTENSIONS = {".m4a", ".mp3", ".mp4", ".mpeg", ".mpg", ".wav", ".ogg", ".webm", ".aac", ".flac"}
SUPPORTED_EXTENSIONS = MEDIA_EXTENSIONS | {".pdf", ".pptx", ".ppt", ".docx", ".zip"}
_WHISPER_MODEL = None


class ExtractionError(RuntimeError):
    pass


def _normalize_text(text: str) -> str:
    return "\n".join(line.rstrip() for line in text.splitlines()).strip()


def _read_pdf(data: bytes, label: str) -> str:
    errors: list[str] = []
    try:
        try:
            import pymupdf as fitz
        except ImportError:
            import fitz  # PyMuPDF compatibility module

        with fitz.open(stream=data, filetype="pdf") as document:
            pages = [page.get_text("text").strip() for page in document]
        page_text = [
            f"[صفحة {number}]\n{page}" if page else f"[صفحة {number}: لا يوجد نص مستخرج]"
            for number, page in enumerate(pages, 1)
        ]
        text = "\n\n".join(page_text)
        if any(pages):
            return text
        errors.append("لم يُعثر على نص قابل للاستخراج؛ قد يكون الملف ممسوحاً ضوئياً")
    except ImportError:
        errors.append("PyMuPDF غير مثبت")
    except Exception as error:
        errors.append(f"تعذر فتح الملف عبر PyMuPDF: {error}")

    try:
        import pdfplumber

        with pdfplumber.open(io.BytesIO(data)) as document:
            pages = [(page.extract_text() or "").strip() for page in document.pages]
        page_text = [
            f"[صفحة {number}]\n{page}" if page else f"[صفحة {number}: لا يوجد نص مستخرج]"
            for number, page in enumerate(pages, 1)
        ]
        text = "\n\n".join(page_text)
        if any(pages):
            return text
        errors.append("pdfplumber لم يعثر على نص؛ قد يكون الملف ممسوحاً ضوئياً")
    except ImportError:
        errors.append("pdfplumber غير مثبت")
    except Exception as error:
        errors.append(f"تعذر فتح الملف عبر pdfplumber: {error}")

    raise ExtractionError(f"{label}: " + "؛ ".join(errors) + ". ثبّت pymupdf أو pdfplumber، واستخدم OCR للملفات الممسوحة.")


def _read_pptx(data: bytes, label: str) -> str:
    try:
        from pptx import Presentation
    except ImportError as error:
        raise ExtractionError(f"{label}: python-pptx غير مثبت.") from error

    presentation = Presentation(io.BytesIO(data))
    slides: list[str] = []
    for number, slide in enumerate(presentation.slides, 1):
        fragments = []
        for shape in slide.shapes:
            if shape.has_text_frame and shape.text.strip():
                fragments.append(shape.text.strip())
            if shape.has_table:
                fragments.extend(
                    " | ".join(cell.text.strip() for cell in row.cells)
                    for row in shape.table.rows
                )
        if fragments:
            slides.append(f"[شريحة {number}]\n" + "\n".join(fragments))
    return "\n\n".join(slides)


def _read_docx(data: bytes, label: str) -> str:
    try:
        from docx import Document
    except ImportError as error:
        raise ExtractionError(f"{label}: python-docx غير مثبت.") from error

    document = Document(io.BytesIO(data))
    parts = [paragraph.text.strip() for paragraph in document.paragraphs if paragraph.text.strip()]
    for table in document.tables:
        parts.extend(" | ".join(cell.text.strip() for cell in row.cells) for row in table.rows)
    return "\n".join(parts)


def _read_legacy_ppt(data: bytes, label: str) -> str:
    converter = shutil.which("libreoffice") or shutil.which("soffice")
    if not converter:
        raise ExtractionError(f"{label}: ملف PPT قديم ويتطلب LibreOffice للتحويل إلى PPTX.")

    with tempfile.TemporaryDirectory(prefix="exam-pipeline-") as directory:
        input_path = Path(directory) / "source.ppt"
        input_path.write_bytes(data)
        result = subprocess.run(
            [converter, "--headless", "--convert-to", "pptx", "--outdir", directory, str(input_path)],
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )
        converted = Path(directory) / "source.pptx"
        if result.returncode or not converted.is_file():
            details = result.stderr.strip() or result.stdout.strip() or "فشل التحويل دون تفاصيل"
            raise ExtractionError(f"{label}: تعذر تحويل PPT عبر LibreOffice: {details}")
        return _read_pptx(converted.read_bytes(), label)


def _read_media(data: bytes, suffix: str, label: str) -> str:
    global _WHISPER_MODEL

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise ExtractionError(f"{label}: ffmpeg غير مثبت، وهو مطلوب لاستخراج الصوت.")
    try:
        from faster_whisper import WhisperModel
    except ImportError as error:
        raise ExtractionError(f"{label}: faster-whisper غير مثبت.") from error

    with tempfile.TemporaryDirectory(prefix="exam-pipeline-") as directory:
        source = Path(directory) / f"source{suffix}"
        audio = Path(directory) / "audio.wav"
        source.write_bytes(data)
        result = subprocess.run(
            [ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-i", str(source),
             "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", str(audio)],
            capture_output=True,
            text=True,
            timeout=1800,
            check=False,
        )
        if result.returncode:
            raise ExtractionError(f"{label}: فشل ffmpeg في استخراج الصوت: {result.stderr.strip()}")

        if _WHISPER_MODEL is None:
            _WHISPER_MODEL = WhisperModel("medium", device="auto", compute_type="int8")
        segments, _ = _WHISPER_MODEL.transcribe(str(audio), language="ar", vad_filter=True)
        return "\n".join(segment.text.strip() for segment in segments if segment.text.strip())


def _extract_bytes(data: bytes, suffix: str, label: str, depth: int = 0) -> list[tuple[str, str]]:
    if depth > 4:
        raise ExtractionError(f"{label}: تجاوزت الأرشيفات المتداخلة الحد المسموح.")

    extension = suffix.lower()
    if extension == ".zip":
        results: list[tuple[str, str]] = []
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for member in archive.infolist():
                    if member.is_dir() or member.filename.startswith("__MACOSX/"):
                        continue
                    member_label = f"{label}!/{member.filename}"
                    member_suffix = Path(member.filename).suffix.lower()
                    if member_suffix not in SUPPORTED_EXTENSIONS:
                        continue
                    results.extend(_extract_bytes(archive.read(member), member_suffix, member_label, depth + 1))
        except (OSError, zipfile.BadZipFile) as error:
            raise ExtractionError(f"{label}: الأرشيف غير صالح: {error}") from error
        return results

    if extension not in SUPPORTED_EXTENSIONS:
        return []
    if extension == ".pdf":
        text = _read_pdf(data, label)
    elif extension == ".pptx":
        text = _read_pptx(data, label)
    elif extension == ".ppt":
        text = _read_legacy_ppt(data, label)
    elif extension == ".docx":
        text = _read_docx(data, label)
    else:
        text = _read_media(data, extension, label)

    if not text.strip():
        raise ExtractionError(f"{label}: لم ينتج الاستخراج أي نص.")
    return [(label, text.strip())]


def extract_course(course_id: str) -> Path:
    try:
        course_files = json.loads(FILES_JSON.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ExtractionError(f"تعذر قراءة {FILES_JSON}: {error}") from error

    if course_id not in course_files:
        raise ExtractionError(f"المادة غير موجودة في {FILES_JSON}: {course_id}")
    if not course_files[course_id]:
        raise ExtractionError(f"لا توجد ملفات مسجلة للمادة {course_id} في {FILES_JSON}.")

    extracted: list[str] = []
    warnings: list[str] = []
    for entry in course_files[course_id]:
        source = ROOT / entry["path"]
        if not source.is_file():
            raise ExtractionError(f"الملف المسجل غير موجود: {entry['path']}")
        pieces = _extract_bytes(source.read_bytes(), source.suffix, entry["path"])
        if not pieces:
            warnings.append(f"تجاوز ملف غير مدعوم: {entry['path']}")
        extracted.extend(
            f"=== المصدر: {label} ===\n{_normalize_text(text)}"
            for label, text in pieces
        )

    if not extracted:
        raise ExtractionError(f"لم يُستخرج أي نص من ملفات {course_id}.")

    output = OUTPUT_DIR / f"{course_id}.txt"
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=OUTPUT_DIR, delete=False, suffix=".tmp"
        ) as temporary:
            temporary.write(_normalize_text("\n\n".join(extracted)) + "\n")
            temporary_path = Path(temporary.name)
        temporary_path.replace(output)
    finally:
        if temporary_path and temporary_path.exists():
            temporary_path.unlink()
    for warning in warnings:
        print(f"تحذير: {warning}", file=sys.stderr)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--course-id", default="asaleeb2", help="رمز المادة كما في data/files.json (الافتراضي: asaleeb2)")
    args = parser.parse_args()
    try:
        output = extract_course(args.course_id)
    except (ExtractionError, OSError, subprocess.TimeoutExpired) as error:
        print(f"خطأ استخراج: {error}", file=sys.stderr)
        return 1
    print(f"اكتمل استخراج {args.course_id}: {output.relative_to(ROOT)} ({output.stat().st_size:,} بايت)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
