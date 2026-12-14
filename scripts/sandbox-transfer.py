#!/usr/bin/env python3
"""Verify DeskCommand native artifacts and extract commit-pinned source safely.

This is a sandbox-side consumer, not an MCP client. The expected digest, size,
commit and source allowlist must come from the authorized request/receipt, not
from the archive being accepted. Never interpret a resource link as delivery.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import unicodedata
import zipfile

MAX_ARTIFACT = 512_000_000
MAX_ZIP = 16 * 1024 * 1024
MAX_SOURCE = 20 * 1024 * 1024
MAX_MANIFEST = 256 * 1024
MAX_CHUNK = 4 * 1024 * 1024
MANIFEST = 'REPO_SNAPSHOT_MANIFEST.json'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(value):
    require(isinstance(value, str) and re.fullmatch(r'[0-9a-fA-F]{64}', value), 'invalid SHA-256')
    return value.lower()


def integer(value, minimum, maximum):
    require(type(value) is int and minimum <= value <= maximum, 'invalid bounded integer')
    return value


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate JSON key')
        result[key] = value
    return result


def decode_json(data):
    return json.loads(data, object_pairs_hook=unique_object)


def read_regular(path, limit):
    # Native files are expected in a private sandbox directory. Do not follow
    # symlinks or accept pipes/devices, and cap actual read size.
    path = Path(path)
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode), 'input is not a regular file')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, 'rb') as f:
        after = os.fstat(f.fileno())
        require(stat.S_ISREG(after.st_mode), 'opened input is not a regular file')
        require(os.path.samestat(before, after), 'input identity changed before open')
        data = f.read(limit + 1)
    require(len(data) <= limit, 'input exceeds expected bound')
    return data


def assemble_chunks(receipts, directory, output, expected_sha, expected_size):
    expected_sha = digest(expected_sha)
    expected_size = integer(expected_size, 1, MAX_ARTIFACT)
    require(isinstance(receipts, list) and 1 <= len(receipts) <= 1024, 'invalid receipt collection')
    first = receipts[0]
    transfer = first['transferId']
    require(isinstance(transfer, str) and re.fullmatch(r'[0-9a-f]{64}', transfer), 'invalid transfer ID')
    chunk_size = integer(first['chunkBytes'], 1, MAX_CHUNK)
    count = (expected_size + chunk_size - 1) // chunk_size
    require(count == len(receipts), 'missing or excess chunks')
    ordered = {}
    for receipt in receipts:
        require(receipt['success'] is True, 'unsuccessful chunk receipt')
        require(receipt['transferId'] == transfer and digest(receipt['sha256']) == expected_sha, 'mixed transfer or wrong archive digest')
        require(integer(receipt['byteCount'], 1, MAX_ARTIFACT) == expected_size, 'wrong archive size')
        require(integer(receipt['chunkBytes'], 1, MAX_CHUNK) == chunk_size, 'wrong chunk size')
        require(integer(receipt['chunkCount'], 1, 1024) == count, 'wrong chunk count')
        idx = integer(receipt['chunkIndex'], 0, count - 1)
        require(idx not in ordered, 'duplicate chunk index')
        offset = idx * chunk_size
        size = min(chunk_size, expected_size - offset)
        require(integer(receipt['chunkOffset'], 0, MAX_ARTIFACT) == offset, 'wrong chunk offset')
        require(integer(receipt['chunkByteCount'], 1, MAX_CHUNK) == size, 'wrong chunk length')
        ordered[idx] = (digest(receipt['chunkSha256']), size)
    output = Path(output)
    require(not os.path.lexists(output), 'output already exists; no overwrite')
    hasher = hashlib.sha256()
    # Only publish a complete, hash-verified file; atomic hard link refuses a
    # racing output. The temp file is owned by this invocation, not by the host.
    fd, temporary = tempfile.mkstemp(prefix='.sandbox-assembly-', dir=output.parent)
    try:
        with os.fdopen(fd, 'wb') as out:
            for idx in range(count):
                expected, size = ordered[idx]
                chunk = Path(directory) / f'chunk-{transfer[:12]}-{idx:06d}.part'
                data = read_regular(chunk, size)
                require(len(data) == size and hashlib.sha256(data).hexdigest() == expected, 'chunk byte identity mismatch')
                out.write(data)
                hasher.update(data)
            out.flush()
            os.fsync(out.fileno())
        require(hasher.hexdigest() == expected_sha, 'aggregate SHA-256 mismatch')
        require(os.stat(temporary).st_size == expected_size, 'aggregate length mismatch')
        os.link(temporary, output)
    finally:
        os.unlink(temporary)
    return {'status': 'MATERIALIZED_VERIFIED', 'sha256': expected_sha, 'byteCount': expected_size, 'chunkCount': count}


def valid_path(value):
    require(isinstance(value, str) and value and len(value) <= 4096, 'invalid source path')
    require(unicodedata.normalize('NFC', value) == value, 'noncanonical Unicode path')
    require(not re.search(r'[\\<>:"|?*\x00-\x1f\x7f]', value), 'unsafe path characters')
    for part in value.split('/'):
        require(part and part not in ('.', '..') and not part.endswith(('.', ' ')), 'unsafe path segment')
        require(not re.match(r'(?i)^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)', part), 'reserved device path')
    require(value.split('/')[0].casefold() != MANIFEST.casefold(), 'reserved manifest path')
    return value


def validate_paths(paths):
    require(isinstance(paths, list) and 1 <= len(paths) <= 128, 'invalid explicit source allowlist')
    seen_files = set()
    seen_nodes = {}
    for name in paths:
        valid_path(name)
        segments = name.split('/')
        for i in range(1, len(segments) + 1):
            prefix = '/'.join(segments[:i])
            key = prefix.casefold()
            kind = 'file' if i == len(segments) else 'directory'
            require(key not in seen_nodes or seen_nodes[key] == (prefix, kind), 'case-fold or file/directory collision')
            seen_nodes[key] = (prefix, kind)
        require(name not in seen_files, 'duplicate source path')
        seen_files.add(name)
    return seen_files


def verify_snapshot(archive, expected_sha, expected_commit, expected_paths):
    expected_sha = digest(expected_sha)
    require(isinstance(expected_commit, str) and re.fullmatch(r'[0-9a-fA-F]{40}|[0-9a-fA-F]{64}', expected_commit), 'invalid exact commit')
    approved = validate_paths(expected_paths)
    raw = read_regular(archive, MAX_ZIP)
    require(hashlib.sha256(raw).hexdigest() == expected_sha, 'archive SHA-256 mismatch')
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        entries = z.infolist()
        require(len(entries) == len(approved) + 1, 'unexpected ZIP entry count')
        seen = set()
        for entry in entries:
            require(entry.filename == entry.orig_filename, 'truncated ZIP filename')
            name = entry.filename
            require(name not in seen, 'duplicate ZIP entry')
            seen.add(name)
            require(name == MANIFEST or name in approved, 'unapproved ZIP entry')
            mode = (entry.external_attr >> 16) & 0xFFFF
            require(not entry.is_dir() and stat.S_IFMT(mode) in (0, stat.S_IFREG), 'nonregular ZIP entry')
            require(not entry.flag_bits & 1, 'encrypted ZIP entry')
            require(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED), 'unsupported compression')
            integer(entry.file_size, 0, MAX_MANIFEST if name == MANIFEST else MAX_SOURCE)
        require(seen == approved | {MANIFEST}, 'archive membership mismatch')
        require(sum(e.file_size for e in entries if e.filename != MANIFEST) <= MAX_SOURCE, 'source size exceeds limit')
        with z.open(MANIFEST) as f:
            manifest_bytes = f.read(MAX_MANIFEST + 1)
        require(len(manifest_bytes) <= MAX_MANIFEST, 'manifest exceeds size limit')
        manifest = decode_json(manifest_bytes)
        require(manifest['format'] == 'deskcommand.git-object-zip.v1' and manifest['sourceKind'] == 'committed-git-objects', 'unexpected manifest format')
        require(manifest['sourceCommit'].lower() == expected_commit.lower(), 'source commit mismatch')
        records = manifest['files']
        require(isinstance(records, list) and len(records) == len(approved), 'invalid manifest file records')
        require(validate_paths([record['path'] for record in records]) == approved, 'manifest allowlist mismatch')
        verified = {}
        for record in records:
            name = record['path']
            size = integer(record['byteCount'], 0, MAX_SOURCE)
            require(z.getinfo(name).file_size == size, 'manifest size mismatch')
            with z.open(name) as f:
                data = f.read(size + 1)
            require(len(data) == size and hashlib.sha256(data).hexdigest() == digest(record['sha256']), 'source file byte identity mismatch')
            verified[name] = data
    return verified, manifest_bytes


def extract_snapshot(archive, output, expected_sha, expected_commit, expected_paths):
    verified, manifest = verify_snapshot(archive, expected_sha, expected_commit, expected_paths)
    output = Path(output)
    # Only a fresh private destination is eligible. Verify every input before
    # creating it. Consumers must require a successful receipt, not existence.
    output.mkdir(mode=0o700)
    try:
        for name, data in [*verified.items(), (MANIFEST, manifest)]:
            target = output.joinpath(*name.split('/'))
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with target.open('xb') as f:
                f.write(data)
            require(read_regular(target, len(data)) == data, 'extracted bytes failed readback')
    except BaseException:
        shutil.rmtree(output)
        raise
    return {'status': 'SOURCE_VERIFIED', 'sha256': digest(expected_sha), 'sourceCommit': expected_commit.lower(), 'fileCount': len(verified)}



def materialize_snapshot(direct, recovered, output, expected_sha, expected_size,
                         expected_commit, expected_paths, receipts=None, chunk_dir=None):
    """Prefer native bytes; recover only from an explicitly supplied verified transfer.

    Never call create_repo_snapshot again. An existing invalid direct artifact is
    a hard failure, not a reason to hide the discrepancy by falling back.
    The caller must obtain expected identity from the original authorized request
    or an independently verified collision candidate, not from these files.
    """
    expected_sha = digest(expected_sha)
    expected_size = integer(expected_size, 1, MAX_ZIP)
    direct, recovered, output = map(Path, (direct, recovered, output))
    require(len({str(p.resolve(strict=False)) for p in (direct, recovered, output)}) == 3,
            'transfer destinations must be distinct')
    if os.path.lexists(direct):
        archive, route = direct, 'native_direct'
    elif os.path.lexists(recovered):
        archive, route = recovered, 'verified_recovery_reuse'
    else:
        require(receipts is not None and chunk_dir is not None, 'MATERIALIZATION_PENDING: verified chunks required')
        assemble_chunks(receipts, chunk_dir, recovered, expected_sha, expected_size)
        archive, route = recovered, 'verified_chunk_recovery'
    # Check exact size as well as the independently authorized digest before extraction.
    raw = read_regular(archive, expected_size)
    require(len(raw) == expected_size and hashlib.sha256(raw).hexdigest() == expected_sha,
            'materialized archive byte identity mismatch')
    result = extract_snapshot(archive, output, expected_sha, expected_commit, expected_paths)
    return {**result, 'route': route, 'byteCount': expected_size, 'snapshotReplayed': False}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    a = commands.add_parser('assemble')
    a.add_argument('--receipts', type=Path, required=True)
    a.add_argument('--directory', type=Path, required=True)
    a.add_argument('--output', type=Path, required=True)
    a.add_argument('--sha256', required=True)
    a.add_argument('--size', type=int, required=True)
    e = commands.add_parser('extract')
    e.add_argument('--archive', type=Path, required=True)
    e.add_argument('--output', type=Path, required=True)
    e.add_argument('--sha256', required=True)
    e.add_argument('--commit', required=True)
    e.add_argument('--paths', type=Path, required=True, help='JSON array of explicitly authorized paths')
    m = commands.add_parser('materialize', help='verify direct native bytes or recover from explicit chunk receipts; never replay snapshot creation')
    m.add_argument('--direct', type=Path, required=True)
    m.add_argument('--recovered', type=Path, required=True)
    m.add_argument('--output', type=Path, required=True)
    m.add_argument('--sha256', required=True)
    m.add_argument('--size', type=int, required=True)
    m.add_argument('--commit', required=True)
    m.add_argument('--paths', type=Path, required=True)
    m.add_argument('--receipts', type=Path)
    m.add_argument('--directory', type=Path)
    args = parser.parse_args()
    if args.command == 'assemble':
        result = assemble_chunks(decode_json(read_regular(args.receipts, 2 * 1024 * 1024)), args.directory, args.output, args.sha256, args.size)
    elif args.command == 'materialize':
        receipts = decode_json(read_regular(args.receipts, 2 * 1024 * 1024)) if args.receipts else None
        result = materialize_snapshot(args.direct, args.recovered, args.output, args.sha256, args.size, args.commit, decode_json(read_regular(args.paths, MAX_MANIFEST)), receipts, args.directory)
    else:
        result = extract_snapshot(args.archive, args.output, args.sha256, args.commit, decode_json(read_regular(args.paths, MAX_MANIFEST)))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
