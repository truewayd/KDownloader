"""Verify uploaded metadata against the already validated local release set."""
import json
import argparse
import re
from pathlib import Path
import sys


def validate_assets(directory, assets):
    expected = {path.name: path.stat().st_size for path in Path(directory).iterdir() if path.is_file()}
    if len(expected) != 7 or not isinstance(assets, list) or len(assets) != len(expected):
        raise ValueError("Release must expose all seven installer and legacy migration assets")
    seen = set()
    for asset in assets:
        if not isinstance(asset, dict):
            raise ValueError("Invalid release asset")
        name = asset.get("name")
        if not isinstance(name, str) or name in seen or name not in expected:
            raise ValueError("Duplicate or unexpected release asset")
        seen.add(name)
        if (asset.get("state") != "uploaded" or type(asset.get("size")) is not int
                or asset["size"] <= 0 or asset["size"] != expected[name]):
            raise ValueError("Release asset is incomplete or its size differs")


def release_assets(releases, tag, release_id=None, *, allow_preview=False):
    if not isinstance(releases, list):
        raise ValueError("Expected a public release list")
    matches = [release for release in releases if isinstance(release, dict) and release.get("tag_name") == tag]
    if len(matches) != 1 or matches[0].get("draft") is not False or (
            matches[0].get("prerelease") is not False and not (allow_preview and matches[0].get("prerelease") is True)):
        raise ValueError("Unexpected public release visibility")
    if release_id is not None and (type(matches[0].get("id")) is not int or matches[0]["id"] != release_id):
        raise ValueError("Public release ID differs from the uploaded release")
    return matches[0].get("assets")


def validate_receipt(receipt, assets):
    if not isinstance(assets, list) or not isinstance(receipt, dict) or not receipt:
        raise ValueError("Missing platform receipt or public metadata")
    seen = set()
    for asset in assets:
        name = asset.get("name") if isinstance(asset, dict) else None
        if not isinstance(name, str) or name in seen:
            raise ValueError("Invalid or duplicate uploaded asset")
        seen.add(name)
        if name in receipt and (asset.get("state") != "uploaded" or type(asset.get("size")) is not int
                                or asset["size"] <= 0 or asset["size"] != receipt[name]["size"]
                                or asset.get("digest") != receipt[name]["digest"]):
            raise ValueError(f"Public file differs from validated artifact: {name}")
    if not receipt.keys() <= seen:
        raise ValueError("Public release does not yet expose the whole platform")


def validate_public(directory, releases, tag, release_id, fallback, *, receipt=None, historical=False, unix=False):
    inline = release_assets(releases, tag, release_id, allow_preview=unix)
    # Match shipped native clients: choose the highest stable numbered build
    # before examining its assets, not GitHub's latest flag or list ordering.
    candidates = [release for release in releases
                  if isinstance(release, dict) and not release.get("draft") and not release.get("prerelease")
                  and re.fullmatch(r"truedown-build-[1-9][0-9]{0,12}", str(release.get("tag_name", "")))]
    newest = max(candidates, key=lambda release: int(release["tag_name"].rsplit("-", 1)[1]), default=None)
    if not (historical or unix) and (newest is None or newest["tag_name"] != tag):
        raise ValueError("Shipped clients would select a different highest stable build")
    # A later platform can land between these two public requests.
    def verify(assets):
        if receipt is not None:
            validate_receipt(receipt, assets)
        else:
            validate_assets(directory, assets)
    verify(fallback)
    try:
        verify(inline)
    except ValueError:
        return False
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory")
    parser.add_argument("--release-tag")
    parser.add_argument("--release-id", type=int)
    parser.add_argument("--asset-metadata", type=Path)
    parser.add_argument("--receipt", type=json.loads)
    parser.add_argument("--historical", action="store_true")
    parser.add_argument("--unix", action="store_true")
    args = parser.parse_args()
    metadata = json.load(sys.stdin)
    if args.asset_metadata:
        if not args.release_tag or not args.release_id or args.release_id <= 0:
            parser.error("Public fallback validation requires a tag and positive release ID")
        if args.historical or args.unix:
            metadata = [metadata]  # An old build can be outside the updater's first page.
        legacy = validate_public(args.directory, metadata, args.release_tag, args.release_id,
                                 json.loads(args.asset_metadata.read_text(encoding="utf-8")),
                                 receipt=args.receipt, historical=args.historical, unix=args.unix)
        if not legacy:
            print("::warning::GitHub omits inline assets; clients before build 48 need a one-time manual upgrade")
        print("Anonymous release-ID discovery verified; legacy inline discovery=" + str(legacy).lower())
        sys.exit(0)
    if args.release_tag:
        metadata = release_assets(metadata, args.release_tag)
    validate_assets(args.directory, metadata)
    print("All installer release assets are uploaded and match local sizes")
