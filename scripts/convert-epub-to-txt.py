#!/usr/bin/env python3
"""按 EPUB spine 阅读顺序将正文转换为无 BOM UTF-8 TXT。"""

from __future__ import annotations

import argparse
import hashlib
import json
import posixpath
import re
import sys
import urllib.parse
import zipfile
from pathlib import Path, PurePosixPath
import xml.etree.ElementTree as ET


BLOCK_TAGS = frozenset({"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "blockquote", "pre"})
WHITESPACE = re.compile(r"[\t\x0b\x0c\r ]+")


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="按 EPUB OPF/spine 阅读顺序提取正文，输出无 BOM UTF-8 TXT。"
    )
    parser.add_argument("--input", required=True, type=Path, help="输入 .epub 文件")
    parser.add_argument("--output", required=True, type=Path, help="独立输出 .txt 文件，不覆盖已有文件")
    parser.add_argument("--title", help="覆盖 EPUB 元数据中的书名")
    parser.add_argument("--author", help="在 TXT 开头写入作者")
    return parser.parse_args()


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def safe_member_path(base: str, href: str) -> str:
    decoded_href = urllib.parse.unquote(href.split("#", 1)[0])
    member = posixpath.normpath(posixpath.join(base, decoded_href))
    pure = PurePosixPath(member)
    if pure.is_absolute() or ".." in pure.parts:
        raise ValueError(f"EPUB 清单包含不安全路径：{href}")
    return member


def element_text(element: ET.Element) -> str:
    parts: list[str] = []

    def visit(node: ET.Element) -> None:
        if node.text:
            parts.append(node.text)
        for child in node:
            if local_name(child.tag) == "br":
                parts.append("\n")
            else:
                visit(child)
            if child.tail:
                parts.append(child.tail)

    visit(element)
    lines = [WHITESPACE.sub(" ", line).strip() for line in "".join(parts).split("\n")]
    return " ".join(line for line in lines if line)


def extract_blocks(document_bytes: bytes, member: str) -> list[str]:
    try:
        document = ET.fromstring(document_bytes)
    except ET.ParseError as error:
        raise ValueError(f"XHTML 无法解析：{member}: {error}") from error

    blocks: list[str] = []
    for element in document.iter():
        if local_name(element.tag) not in BLOCK_TAGS:
            continue
        if any(local_name(child.tag) in BLOCK_TAGS for child in element.iter() if child is not element):
            continue
        value = element_text(element)
        if value:
            blocks.append(value)
    return blocks


def find_required(root: ET.Element, expression: str, description: str) -> ET.Element:
    element = root.find(expression)
    if element is None:
        raise ValueError(f"EPUB 缺少{description}")
    return element


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def convert(input_path: Path, output_path: Path, title_override: str | None, author: str | None) -> dict[str, object]:
    input_path = input_path.resolve()
    output_path = output_path.resolve()
    if input_path.suffix.lower() != ".epub" or not input_path.is_file():
        raise ValueError("输入必须是存在的 .epub 文件")
    if output_path.suffix.lower() != ".txt":
        raise ValueError("输出必须使用 .txt 扩展名")
    if input_path == output_path:
        raise ValueError("输出不能覆盖输入文件")
    if output_path.exists():
        raise FileExistsError(f"输出已经存在：{output_path}")

    source_bytes = input_path.read_bytes()
    with zipfile.ZipFile(input_path) as archive:
        container = ET.fromstring(archive.read("META-INF/container.xml"))
        rootfile = find_required(container, ".//{*}rootfile", "OPF rootfile")
        opf_path = rootfile.attrib.get("full-path")
        if not opf_path:
            raise ValueError("EPUB rootfile 缺少 full-path")
        opf_path = safe_member_path("", opf_path)
        package = ET.fromstring(archive.read(opf_path))
        opf_base = posixpath.dirname(opf_path)

        manifest = {
            item.attrib["id"]: item.attrib
            for item in package.findall(".//{*}manifest/{*}item")
            if "id" in item.attrib
        }
        spine_ids = [
            item.attrib["idref"]
            for item in package.findall(".//{*}spine/{*}itemref")
            if "idref" in item.attrib
        ]
        if not spine_ids:
            raise ValueError("EPUB spine 为空")

        metadata_title = package.findtext(".//{http://purl.org/dc/elements/1.1/}title")
        metadata_authors = [
            value.strip()
            for value in (
                node.text for node in package.findall(".//{http://purl.org/dc/elements/1.1/}creator")
            )
            if value and value.strip()
        ]
        title = (title_override or metadata_title or input_path.stem).strip()
        effective_authors = [author.strip()] if author and author.strip() else metadata_authors

        documents: list[str] = []
        text_document_count = 0
        block_count = 0
        for idref in spine_ids:
            item = manifest.get(idref)
            if item is None:
                raise ValueError(f"spine 引用了不存在的 manifest id：{idref}")
            if item.get("media-type") not in {"application/xhtml+xml", "text/html"}:
                continue
            href = item.get("href")
            if not href:
                raise ValueError(f"manifest 项缺少 href：{idref}")
            member = safe_member_path(opf_base, href)
            blocks = extract_blocks(archive.read(member), member)
            if not blocks:
                continue
            documents.append("\n".join(blocks))
            text_document_count += 1
            block_count += len(blocks)

    header = [f"书名：{title}"]
    if effective_authors:
        header.append(f"作者：{'、'.join(effective_authors)}")
    output_text = "\n".join(header) + "\n\n" + "\n\n".join(documents) + "\n"
    if "\ufffd" in output_text:
        raise ValueError("转换结果含 Unicode 替换字符 U+FFFD")
    output_bytes = output_text.encode("utf-8")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("xb") as stream:
        stream.write(output_bytes)

    return {
        "ok": True,
        "input": str(input_path),
        "output": str(output_path),
        "title": title,
        "authors": effective_authors,
        "spineItems": len(spine_ids),
        "textDocuments": text_document_count,
        "textBlocks": block_count,
        "characters": len(output_text),
        "sourceBytes": len(source_bytes),
        "outputBytes": len(output_bytes),
        "sourceSha256": sha256(source_bytes),
        "outputSha256": sha256(output_bytes),
        "encoding": "utf-8-without-bom",
    }


def main() -> int:
    args = parse_arguments()
    try:
        report = convert(args.input, args.output, args.title, args.author)
    except Exception as error:  # CLI 边界统一转换为可读错误。
        print(json.dumps({"ok": False, "error": type(error).__name__, "message": str(error)}, ensure_ascii=True))
        return 2
    print(json.dumps(report, ensure_ascii=True, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
