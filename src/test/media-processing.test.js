import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectMediaContainer } from "../services/media-processing.js";

describe("detectMediaContainer", () => {
  it("recognizes MP4, WebM, OGG, and MP3 signatures", () => {
    const mp4 = Buffer.alloc(1024);
    mp4.write("ftyp", 4);
    const webm = Buffer.alloc(1024);
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(webm);
    const ogg = Buffer.alloc(1024);
    ogg.write("OggS");
    const mp3 = Buffer.alloc(1024);
    mp3.write("ID3");

    assert.equal(detectMediaContainer(mp4), "mp4");
    assert.equal(detectMediaContainer(webm), "ebml");
    assert.equal(detectMediaContainer(ogg), "ogg");
    assert.equal(detectMediaContainer(mp3), "mp3");
  });

  it("rejects empty, undersized, HTML, and JSON responses", () => {
    assert.equal(detectMediaContainer(Buffer.alloc(0)), null);
    assert.equal(detectMediaContainer(Buffer.alloc(1023)), null);
    assert.equal(
      detectMediaContainer(Buffer.from("<html>".padEnd(1024, " "))),
      null,
    );
    assert.equal(
      detectMediaContainer(Buffer.from('{"error":"blocked"}'.padEnd(1024, " "))),
      null,
    );
  });
});
