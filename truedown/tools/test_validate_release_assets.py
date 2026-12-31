import copy
from pathlib import Path
import tempfile
import unittest

from validate_release_assets import release_assets, validate_assets, validate_public


class UploadedAssetsTests(unittest.TestCase):
    def test_platform_visibility_allows_other_platforms_and_historical_releases(self):
        local = {"size": 7, "digest": "sha256:" + "b" * 64}
        asset = dict(local, name="mac.zip", state="uploaded")
        release = {"tag_name": "truedown-build-48", "id": 48, "draft": False,
                   "prerelease": True, "assets": [asset]}
        newer = dict(release, id=49, tag_name="truedown-build-49", prerelease=False)

        def verify(assets, **options):
            return validate_public(None, [release, newer], release["tag_name"], 48,
                                   assets, receipt={"mac.zip": local}, **options)

        self.assertTrue(verify([asset, {"name": "linux.tar.gz"}], unix=True))
        with self.assertRaises(ValueError):
            verify([asset], historical=True)
        release["prerelease"] = False
        self.assertTrue(verify([asset], historical=True))
        with self.assertRaisesRegex(ValueError, "highest stable"):
            verify([asset])
        for assets in [[], [asset, asset], [dict(asset, digest="wrong")], [dict(asset, state="starter")]]:
            with self.assertRaises(ValueError):
                verify(assets, unix=True)

    def test_public_release_selection(self):
        release = {"tag_name": "truedown-build-48", "draft": False, "prerelease": False, "assets": ["fixture"]}
        self.assertEqual(release_assets([release], "truedown-build-48"), ["fixture"])
        for releases in [None, [], [release, release], [{**release, "draft": True}], [{**release, "prerelease": True}]]:
            with self.subTest(releases=releases), self.assertRaises(ValueError):
                release_assets(releases, "truedown-build-48")

    def test_upload_completeness_and_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            assets = []
            for index in range(7):
                name = f"asset-{index}"
                Path(directory, name).write_bytes(b"payload")
                assets.append({"name": name, "state": "uploaded", "size": 7})
            validate_assets(directory, assets)
            release = {"id": 48, "tag_name": "truedown-build-48", "draft": False, "prerelease": False, "assets": assets}
            self.assertTrue(validate_public(directory, [release], "truedown-build-48", 48, assets))
            older = {**release, "id": 47, "tag_name": "truedown-build-47"}
            preview = {**release, "id": 50, "tag_name": "truedown-build-50", "prerelease": True}
            self.assertTrue(validate_public(directory, [older, preview, release], "truedown-build-48", 48, assets))
            newer = {**release, "id": 49, "tag_name": "truedown-build-49", "assets": []}
            with self.assertRaisesRegex(ValueError, "highest stable build"):
                validate_public(directory, [release, newer], "truedown-build-48", 48, assets)
            release["assets"] = []
            self.assertFalse(validate_public(directory, [release], "truedown-build-48", 48, assets))
            with self.assertRaises(ValueError):
                validate_public(directory, [release], "truedown-build-48", 49, assets)
            with self.assertRaises(ValueError):
                validate_public(directory, [release], "truedown-build-48", 48, assets[:6])
            invalid = [[], assets[:6], None, [*assets[:6], assets[0]], [*assets[:6], None]]
            for field, value in [("state", "new"), ("size", 6), ("size", True), ("name", "other")]:
                changed = copy.deepcopy(assets)
                changed[0][field] = value
                invalid.append(changed)
            for candidate in invalid:
                with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                    validate_assets(directory, candidate)


if __name__ == "__main__":
    unittest.main()
