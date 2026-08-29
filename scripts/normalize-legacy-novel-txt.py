#!/usr/bin/env python3
"""将旧小说 TXT 转成无 BOM UTF-8，并按显式策略包装非标准章节标题。"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


CHINESE_ORDINAL = r"[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟0-9０-９]+"
VOLUME_CHAPTER_HEADING = re.compile(
    rf"^(?:正文\s*)?(?:第\s*{CHINESE_ORDINAL}\s*册\s*)?第\s*{CHINESE_ORDINAL}\s*章.*$"
)
EMBEDDED_VOLUME_CHAPTER_HEADING = re.compile(
    rf"^(?P<body>.+[。！？!?])(?P<heading>第\s*{CHINESE_ORDINAL}\s*册\s*第\s*{CHINESE_ORDINAL}\s*章.*)$"
)


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="旧小说 TXT 编码与章节标题规范化；输出始终为无 BOM UTF-8。"
    )
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument(
        "--source-encoding",
        choices=("utf-8", "utf-8-sig", "gbk", "gb18030"),
        required=True,
    )
    parser.add_argument(
        "--heading-strategy",
        choices=("none", "before-update-marker", "volume-chapter"),
        default="none",
    )
    parser.add_argument("--update-marker", default="更新时间:")
    parser.add_argument(
        "--drop-consecutive-headings",
        action="store_true",
        help="删除正文为空且后一个非空行仍为章节标题的冗余主标题",
    )
    parser.add_argument("--replace", action="store_true", help="允许替换已有的独立输出文件")
    return parser.parse_args()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def wrap_heading(sequence: int, original: str) -> str:
    return f"第{sequence:04d}章 {original.strip()}"


def normalize_before_update_marker(lines: list[str], marker: str) -> tuple[list[str], int, int]:
    heading_indexes: set[int] = set()
    for index, line in enumerate(lines):
        if not line.lstrip().startswith(marker):
            continue
        for previous in range(index - 1, -1, -1):
            if lines[previous].strip():
                heading_indexes.add(previous)
                break

    for sequence, line_index in enumerate(sorted(heading_indexes), start=1):
        lines[line_index] = wrap_heading(sequence, lines[line_index])
    return lines, len(heading_indexes), 0


def normalize_volume_chapters(
    lines: list[str], drop_consecutive_headings: bool
) -> tuple[list[str], int, int, int]:
    logical_lines: list[tuple[str, bool]] = []
    embedded_split_count = 0
    for line in lines:
        stripped = line.strip()
        if VOLUME_CHAPTER_HEADING.fullmatch(stripped):
            logical_lines.append((stripped, True))
            continue

        embedded = EMBEDDED_VOLUME_CHAPTER_HEADING.fullmatch(stripped)
        if embedded:
            logical_lines.append((embedded.group("body"), False))
            embedded_split_count += 1
            logical_lines.append((embedded.group("heading"), True))
            continue
        logical_lines.append((line, False))

    redundant_indexes: set[int] = set()
    if drop_consecutive_headings:
        for index, (line, is_heading) in enumerate(logical_lines):
            if not is_heading:
                continue
            for following in range(index + 1, len(logical_lines)):
                next_line, next_is_heading = logical_lines[following]
                if not next_line.strip():
                    continue
                if next_is_heading:
                    redundant_indexes.add(index)
                break

    output: list[str] = []
    heading_count = 0
    for index, (line, is_heading) in enumerate(logical_lines):
        if index in redundant_indexes:
            continue
        if is_heading:
            heading_count += 1
            output.append(wrap_heading(heading_count, line))
        else:
            output.append(line)
    return output, heading_count, embedded_split_count, len(redundant_indexes)


def normalize_text(
    text: str, strategy: str, marker: str, drop_consecutive_headings: bool
) -> tuple[str, int, int, int]:
    normalized = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    if strategy == "before-update-marker":
        lines, heading_count, embedded_split_count = normalize_before_update_marker(lines, marker)
        dropped_heading_count = 0
    elif strategy == "volume-chapter":
        lines, heading_count, embedded_split_count, dropped_heading_count = normalize_volume_chapters(
            lines, drop_consecutive_headings
        )
    else:
        heading_count = 0
        embedded_split_count = 0
        dropped_heading_count = 0
    return "\n".join(lines), heading_count, embedded_split_count, dropped_heading_count


def main() -> int:
    args = parse_arguments()
    try:
        input_path = args.input.resolve()
        output_path = args.output.resolve()
        if not input_path.is_file() or input_path.suffix.lower() != ".txt":
            raise ValueError("输入必须是存在的 .txt 文件")
        if output_path.suffix.lower() != ".txt":
            raise ValueError("输出必须使用 .txt 扩展名")
        if input_path == output_path:
            raise ValueError("输出不能覆盖输入源")
        if output_path.exists() and not args.replace:
            raise FileExistsError(f"输出已经存在：{output_path}")

        source_bytes = input_path.read_bytes()
        source_text = source_bytes.decode(args.source_encoding, errors="strict")
        output_text, heading_count, embedded_split_count, dropped_heading_count = normalize_text(
            source_text,
            args.heading_strategy,
            args.update_marker,
            args.drop_consecutive_headings,
        )
        if "\ufffd" in output_text:
            raise ValueError("规范化结果含 Unicode 替换字符 U+FFFD")
        output_bytes = output_text.encode("utf-8")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        mode = "wb" if args.replace else "xb"
        with output_path.open(mode) as stream:
            stream.write(output_bytes)

        report = {
            "ok": True,
            "input": str(input_path),
            "output": str(output_path),
            "sourceEncoding": args.source_encoding,
            "outputEncoding": "utf-8-without-bom",
            "headingStrategy": args.heading_strategy,
            "headingTransforms": heading_count,
            "embeddedHeadingSplits": embedded_split_count,
            "droppedConsecutiveEmptyHeadings": dropped_heading_count,
            "sourceBytes": len(source_bytes),
            "outputBytes": len(output_bytes),
            "sourceSha256": sha256(source_bytes),
            "outputSha256": sha256(output_bytes),
        }
        print(json.dumps(report, ensure_ascii=True, indent=2))
        return 0
    except Exception as error:
        print(json.dumps({"ok": False, "error": type(error).__name__, "message": str(error)}, ensure_ascii=True))
        return 2


if __name__ == "__main__":
    sys.exit(main())
