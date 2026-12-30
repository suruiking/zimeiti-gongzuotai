"""Run with python -m unittest discover -s tests -p test_asset_upload.py."""
import asyncio
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError

from app import main as m, services

VIDEO = b"\x00\x00\x00\x18ftypisom" + bytes(48)


class UploadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        engine = create_engine(f"sqlite:///{self.root / 'test.db'}")
        self.addCleanup(engine.dispose)
        m.Base.metadata.create_all(engine)
        self.enterContext(patch.multiple(m, DATA=self.root, engine=engine))
        self.enterContext(patch.object(services, "DATA", self.root))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=m.app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.key = str(uuid4())

    async def upload(self, data=VIDEO, name="测试.mp4", keyed=True):
        return await self.client.post("/api/assets", files={"video": (name, data, "video/mp4")},
                                      headers={"Idempotency-Key": self.key} if keyed else {})

    async def receipt(self):
        return await self.client.get("/api/assets/by-request/" + self.key)

    def assert_count(self, count):
        with m.Session(m.engine) as db:
            self.assertEqual(db.scalar(select(func.count()).select_from(m.Asset)), count)
        self.assertEqual(len(list(self.root.glob("*.mp4"))), count)

    async def test_lost_response_and_repeat(self):
        self.assertEqual((await self.receipt()).status_code, 404)
        original = await self.upload()
        self.assertEqual(original.status_code, 201)
        with patch.object(m, "uuid4", side_effect=AssertionError("重复请求不应再分配文件")):
            again = await self.upload()
        self.assertEqual(again.json(), original.json())
        receipt = (await self.receipt()).json()
        self.assertEqual(receipt, {**original.json(), "sha256": hashlib.sha256(VIDEO).hexdigest()})
        self.assertEqual((await self.client.get("/api/assets/" + receipt["id"])).content, VIDEO)
        self.assert_count(1)

    async def test_simultaneous_duplicates(self):
        results = await asyncio.gather(*(self.upload() for _ in range(5)))
        self.assertTrue(all(r.status_code == 201 for r in results))
        self.assertEqual(len({r.json()["id"] for r in results}), 1)
        self.assert_count(1)

    async def test_simultaneous_different_bytes(self):
        data = [VIDEO, VIDEO[:-1] + b"x"]
        results = await asyncio.gather(*(self.upload(value) for value in data))
        self.assertEqual(sorted(r.status_code for r in results), [201, 409])
        saved = next(value for value, result in zip(data, results) if result.status_code == 201)
        self.assertEqual(next(self.root.glob("*.mp4")).read_bytes(), saved)
        self.assert_count(1)

    async def test_existing_database_accepts_receipt_table(self):
        with m.Session(m.engine) as db:
            m.AssetUpload.__table__.drop(m.engine)
            original = uuid4().hex
            db.add(m.Asset(id=original, filename="legacy.mp4", size=len(VIDEO)))
            db.commit()
        path = self.root / (original + ".mp4")
        path.write_bytes(VIDEO)
        m.Base.metadata.create_all(m.engine)
        with m.Session(m.engine) as db:
            self.assertTrue(m.video_intact(db, db.get(m.Asset, original)))
            path.write_bytes(VIDEO[:-1])
            self.assertFalse(m.video_intact(db, db.get(m.Asset, original)))
        self.assertEqual((await self.upload()).status_code, 201)
        self.assert_count(2)

    async def test_same_key_different_content_or_name(self):
        await self.upload()
        self.assertEqual((await self.upload(VIDEO[:-1] + b"x")).status_code, 409)
        self.assertEqual((await self.upload(name="other.mp4")).status_code, 409)
        self.assert_count(1)

    async def test_legacy_stays_independent(self):
        a, b = await self.upload(keyed=False), await self.upload(keyed=False)
        self.assertNotEqual(a.json()["id"], b.json()["id"])
        self.assertEqual(set(a.json()), {"id", "size", "filename"})
        self.assert_count(2)

    async def test_invalid_files_do_not_consume_key(self):
        self.assertEqual((await self.upload(b"bad")).status_code, 400)
        with patch.object(m, "MAX_VIDEO", 12):
            self.assertEqual((await self.upload()).status_code, 413)
        self.assert_count(0)
        self.assertEqual((await self.upload()).status_code, 201)
        self.assert_count(1)

    async def test_reject_invalid_key(self):
        self.key = "broken"
        self.assertEqual((await self.upload()).status_code, 422)
        self.assert_count(0)

    async def test_lost_or_changed_file_blocks_receipt_and_preflight(self):
        asset = (await self.upload()).json()
        path = self.root / (asset["id"] + ".mp4")
        async def issues():
            result = await self.client.post("/api/publish/preflight", json={
                "asset_id": asset["id"], "entries": [{"platform": "douyin", "title": "测试"}]})
            return [s for s in result.json()[0]["issues"] if "视频文件" in s]
        self.assertFalse(await issues())
        for bad in (VIDEO[:-1] + b"z", VIDEO[:-5], None):
            if bad:
                path.write_bytes(bad)
            else:
                path.unlink()
            self.assertTrue(await issues())
            self.assertEqual((await self.receipt()).status_code, 409)
            self.assertEqual((await self.upload()).status_code, 409)
        self.assertFalse(path.exists())

    async def test_collision_does_not_delete_existing_file(self):
        fixed = uuid4()
        path = self.root / (fixed.hex + ".mp4")
        path.write_bytes(b"previous")
        with patch.object(m, "uuid4", return_value=fixed):
            with self.assertRaises(FileExistsError):
                await self.upload()
        self.assertEqual(path.read_bytes(), b"previous")

    async def test_unkeyed_video_integrity(self):
        asset = (await self.upload(keyed=False)).json()
        path = self.root / (asset["id"] + ".mp4")
        path.write_bytes(VIDEO[:-1] + b"z")
        with m.Session(m.engine) as db:
            self.assertFalse(m.video_intact(db, db.get(m.Asset, asset["id"])))

    async def test_cover_collision_and_failed_commit(self):
        fixed = uuid4()
        path = self.root / (fixed.hex + ".cover")
        path.write_bytes(b"existing cover")
        async def upload():
            return await self.client.post("/api/covers", files={
                "image": ("sample.jpg", b"\xff\xd8\xfftest\xff\xd9", "image/jpeg")})
        with patch.object(m, "uuid4", return_value=fixed):
            with self.assertRaises(FileExistsError):
                await upload()
            self.assertEqual(path.read_bytes(), b"existing cover")
            path.unlink()
            with patch.object(m.Session, "commit", side_effect=RuntimeError("db unavailable")):
                with self.assertRaises(RuntimeError):
                    await upload()
            self.assertFalse(path.exists())
            self.assertEqual((await upload()).status_code, 201)
            self.assertTrue(path.is_file())

    async def test_failed_commit_removes_new_file(self):
        with patch.object(m.Session, "commit", side_effect=IntegrityError("test", None, Exception())):
            with self.assertRaises(IntegrityError):
                await self.upload()
        self.assert_count(0)
        self.assertEqual((await self.upload()).status_code, 201)


if __name__ == "__main__":
    unittest.main()
