import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../popup/search.js", import.meta.url), "utf8");
const context = vm.createContext({ URL });
vm.runInContext(source, context);
const { buildSearchUrl, parseCreatorUrl } = context.KDPopupSearch;

test("Cum.st uses creator search and accepts canonical creator URLs only", () => {
    assert.equal(buildSearchUrl("cumst", "a & b"), "https://cum.st/creators?cq=a+%26+b");
    const creator = parseCreatorUrl("https://cum.st/creators/onlyfans/a.b?page=2");
    assert.equal(creator.origin, "https://cum.st");
    assert.equal(creator.userId, "a.b");
    assert.equal(creator.service, "onlyfans");
    for (const url of ["https://cum.st/creators/onlyfans/a/post/42", "https://cum.st/creators/fansly/a%2Fb",
        "https://cdn.cum.st/creators/onlyfans/a", "http://cum.st/creators/onlyfans/a"]) {
        assert.equal(parseCreatorUrl(url), null);
    }
});

test("buildSearchUrl creates favorited artist searches", () => {
    assert.equal(
        buildSearchUrl("pawchive", "alice & bob"),
        "https://pawchive.pw/artists?q=alice+%26+bob&sort_by=favorited"
    );
    assert.equal(
        buildSearchUrl("kemono", " creator "),
        "https://kemono.cr/artists?q=creator&sort_by=favorited"
    );
    assert.equal(
        buildSearchUrl("coomer", "creator"),
        "https://coomer.st/artists?q=creator&sort_by=favorited"
    );
});

test("buildSearchUrl creates CoomerFans root searches", () => {
    assert.equal(
        buildSearchUrl("coomerfans", "creator"),
        "https://coomerfans.com/?q=creator"
    );
});

test("buildSearchUrl rejects empty queries and unknown sites", () => {
    assert.equal(buildSearchUrl("pawchive", "  "), null);
    assert.equal(buildSearchUrl("unknown", "creator"), null);
    assert.equal(buildSearchUrl("pawchive", "x".repeat(513)), null);
});

test("parseCreatorUrl accepts only supported HTTPS creator pages", () => {
    assert.deepEqual(
        JSON.parse(JSON.stringify(parseCreatorUrl("https://kemono.cr/patreon/user/42"))),
        {
            origin: "https://kemono.cr",
            host: "kemono.cr",
            service: "patreon",
            userId: "42",
        }
    );
    assert.equal(parseCreatorUrl("https://example.com/patreon/user/42"), null);
    assert.equal(parseCreatorUrl("http://kemono.cr/patreon/user/42"), null);
    assert.equal(parseCreatorUrl("https://127.0.0.1/api/user/42"), null);
    assert.equal(parseCreatorUrl("https://user:secret@kemono.cr/patreon/user/42"), null);
    assert.equal(parseCreatorUrl("https://kemono.cr/patreon/user/42/post/99"), null);
    assert.equal(parseCreatorUrl(`https://kemono.cr/patreon/user/${"x".repeat(513)}`), null);
});
