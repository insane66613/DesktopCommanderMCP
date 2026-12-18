import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import tempfile
import unittest
import warnings
import zipfile

spec = importlib.util.spec_from_file_location('sandbox_transfer', Path(__file__).resolve().parents[1] / 'scripts/sandbox-transfer.py')
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)
sha = lambda data: hashlib.sha256(data).hexdigest()
COMMIT = 'a' * 40
TRANSFER = 'b' * 64


class SandboxTransferTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)

    def chunks(self):
        data = b'123456789'
        receipts = []
        for idx, offset in enumerate(range(0, len(data), 4)):
            part = data[offset:offset+4]
            (self.root / f'chunk-{TRANSFER[:12]}-{idx:06d}.part').write_bytes(part)
            receipts.append(dict(success=True, transferId=TRANSFER, sha256=sha(data), byteCount=len(data), chunkBytes=4, chunkCount=3, chunkIndex=idx, chunkOffset=offset, chunkByteCount=len(part), chunkSha256=sha(part)))
        return receipts, data

    def assemble(self, receipts, data, out='out.zip', expected=None):
        return transfer.assemble_chunks(receipts, self.root, self.root / out, expected or sha(data), len(data))

    def archive(self, entries=None, records=None, extra=None, commit=COMMIT):
        entries = entries if entries is not None else [('src/a.ts', b'hello'), ('package.json', b'{}')]
        records = records if records is not None else [dict(path=n, sha256=sha(b), byteCount=len(b)) for n, b in entries]
        p = self.root / 'snapshot.zip'
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', UserWarning)
            with zipfile.ZipFile(p, 'w', compression=zipfile.ZIP_DEFLATED) as z:
                for n, b in entries:
                    z.writestr(n, b)
                if extra:
                    z.writestr(*extra)
                z.writestr(transfer.MANIFEST, json.dumps(dict(format='deskcommand.git-object-zip.v1', sourceKind='committed-git-objects', sourceCommit=commit, files=records)))
        return p, sha(p.read_bytes())

    def extract(self, p, digest, paths=None, commit=COMMIT, output='source'):
        return transfer.extract_snapshot(p, self.root / output, digest, commit, paths or ['src/a.ts', 'package.json'])

    def assert_rejected(self, function, *args, output='out.zip', **kwargs):
        with self.assertRaises((ValueError, OSError, zipfile.BadZipFile, KeyError, TypeError)):
            function(*args, **kwargs)
        self.assertFalse((self.root / output).exists())
        self.assertFalse(list(self.root.glob('.sandbox-assembly-*')))

    def test_out_of_order_chunks(self):
        receipts, data = self.chunks()
        result = self.assemble(receipts[::-1], data)
        self.assertEqual((self.root / 'out.zip').read_bytes(), data)
        self.assertEqual(result['status'], 'MATERIALIZED_VERIFIED')

    def test_missing_duplicate_mixed_and_offset(self):
        for mode in ('missing', 'duplicate', 'mixed', 'offset', 'size', 'bool'):
            with self.subTest(mode=mode):
                r, data = self.chunks()
                if mode == 'missing': r.pop()
                if mode == 'duplicate': r[2] = r[0]
                if mode == 'mixed': r[2]['transferId'] = 'c' * 64
                if mode == 'offset': r[2]['chunkOffset'] = 0
                if mode == 'size': r[2]['chunkByteCount'] = 2
                if mode == 'bool': r[0]['chunkIndex'] = False
                self.assert_rejected(self.assemble, r, data)

    def test_tampered_chunk(self):
        r, data = self.chunks()
        (self.root / f'chunk-{TRANSFER[:12]}-000001.part').write_bytes(b'0000')
        self.assert_rejected(self.assemble, r, data)

    def test_wrong_final_hash(self):
        r, data = self.chunks()
        for item in r: item['sha256'] = 'f' * 64
        self.assert_rejected(self.assemble, r, data, expected='f' * 64)

    def test_no_overwrite(self):
        r, data = self.chunks()
        (self.root / 'out.zip').write_bytes(b'keep')
        with self.assertRaises(ValueError): self.assemble(r, data)
        self.assertEqual((self.root / 'out.zip').read_bytes(), b'keep')

    def test_symlink_input(self):
        r, data = self.chunks()
        p = self.root / f'chunk-{TRANSFER[:12]}-000001.part'
        p.rename(self.root / 'other')
        try: p.symlink_to(self.root / 'other')
        except OSError: self.skipTest('symlinks unavailable')
        self.assert_rejected(self.assemble, r, data)

    def test_extract_valid(self):
        p, digest = self.archive()
        result = self.extract(p, digest)
        self.assertEqual(result['sourceCommit'], COMMIT)
        self.assertEqual((self.root / 'source/src/a.ts').read_bytes(), b'hello')
        self.assertEqual((self.root / 'source/package.json').read_bytes(), b'{}')

    def test_wrong_commit_archive_digest_and_allowlist(self):
        p, d = self.archive()
        for actual_d, commit, paths in [('f'*64, COMMIT, None), (d, 'c'*40, None), (d, COMMIT, ['package.json'])]:
            self.assert_rejected(self.extract, p, actual_d, paths=paths, commit=commit, output='source')

    def test_bad_manifest_hash_and_size(self):
        for size in (5, 6):
            p, d = self.archive(records=[dict(path='src/a.ts', sha256='f'*64, byteCount=size), dict(path='package.json', sha256=sha(b'{}'), byteCount=2)])
            self.assert_rejected(self.extract, p, d, output='source')

    def test_duplicate_and_extra_entry(self):
        for name in ('src/a.ts', 'outside.txt', '../escape'):
            p, d = self.archive(extra=(name, b'bad'))
            self.assert_rejected(self.extract, p, d, output='source')
        self.assertFalse((self.root / 'escape').exists())

    def test_path_aliases(self):
        for paths in [['../escape'], ['/root'], ['C:/a'], ['x.'], ['a '], ['CON.txt'], ['a\\b'], ['Src/a', 'src/b'], ['a', 'a/b'], ['a', 'A'], [transfer.MANIFEST + '/x']]:
            with self.subTest(paths=paths), self.assertRaises(ValueError): transfer.validate_paths(paths)

    def test_archive_symlink(self):
        info = zipfile.ZipInfo('extra')
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        p, d = self.archive(entries=[('package.json', b'{}')], extra=(info, b'elsewhere'), records=[dict(path='package.json', sha256=sha(b'{}'), byteCount=2), dict(path='extra', sha256=sha(b'elsewhere'), byteCount=9)])
        self.assert_rejected(self.extract, p, d, paths=['package.json','extra'], output='source')

    def test_duplicate_json_keys(self):
        with self.assertRaises(ValueError): transfer.decode_json('{"key":1,"key":2}')

    def test_existing_source_preserved(self):
        p, d = self.archive()
        (self.root / 'source').mkdir()
        (self.root / 'source/keep').write_bytes(b'keep')
        with self.assertRaises(FileExistsError): self.extract(p, d)
        self.assertEqual((self.root / 'source/keep').read_bytes(), b'keep')


    def materialize(self, direct, d, size, receipts=None, output='source'):
        return transfer.materialize_snapshot(direct, self.root/'recovered.zip', self.root/output,
            d, size, COMMIT, ['src/a.ts','package.json'], receipts, self.root)

    def test_materialize_direct_and_invalid_direct_no_fallback(self):
        p, d = self.archive()
        size = p.stat().st_size
        self.assertEqual(self.materialize(p,d,size)['route'], 'native_direct')
        p.write_bytes(b'corrupt')
        with self.assertRaises(ValueError): self.materialize(p,d,size,output='source2')
        self.assertFalse((self.root/'recovered.zip').exists())
        self.assertFalse((self.root/'source2').exists())

    def test_materialize_recovery_and_reuse(self):
        p,d = self.archive()
        data = p.read_bytes(); p.unlink()
        step=100; count=(len(data)+step-1)//step; receipts=[]
        for idx, offset in enumerate(range(0,len(data),step)):
            part=data[offset:offset+step]
            (self.root/f'chunk-{TRANSFER[:12]}-{idx:06d}.part').write_bytes(part)
            receipts.append(dict(success=True, transferId=TRANSFER, sha256=d, byteCount=len(data), chunkBytes=step, chunkCount=count, chunkIndex=idx, chunkOffset=offset, chunkByteCount=len(part), chunkSha256=sha(part)))
        with self.assertRaisesRegex(ValueError,'MATERIALIZATION_PENDING'):
            self.materialize(p,d,len(data))
        self.assertEqual(self.materialize(p,d,len(data),receipts)['route'],'verified_chunk_recovery')
        self.assertEqual(self.materialize(p,d,len(data),output='source2')['route'],'verified_recovery_reuse')
        with self.assertRaises(FileExistsError): self.materialize(p,d,len(data))
        self.assertEqual((self.root/'source/src/a.ts').read_bytes(),b'hello')


if __name__ == '__main__': unittest.main()
