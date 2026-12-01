import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

/**
 * The desktop shell's management client talks exclusively to the local loopback endpoint over a
 * cleanroom HTTP/1.1 TCP client (`127.0.0.1:<port>`). It never resolves DNS, never honors
 * HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / system proxy settings, and never follows redirects.
 */
describe("desktop management transport", () => {
  const source = readFileSync(repoPath("desktop", "src-tauri", "src", "proxy.rs"), "utf8");

  test("the proxy client binds directly to 127.0.0.1 and bypasses system proxy resolution", () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const dispatchStart = code.indexOf("async fn dispatch(");
    expect(dispatchStart).toBeGreaterThan(-1);
    const dispatchBody = code.slice(dispatchStart, code.indexOf("\n    }", dispatchStart));
    expect(dispatchBody).toContain('self.endpoint.host != "127.0.0.1"');
    expect(dispatchBody).toContain('parsed.scheme() != "http"');
    expect(dispatchBody).toContain('parsed.host_str() != Some("127.0.0.1")');
    expect(dispatchBody).toContain("SocketAddr::from((Ipv4Addr::LOCALHOST, self.endpoint.port))");
    expect(dispatchBody).toContain("TcpStream::connect(addr)");
    expect(code).not.toMatch(/reqwest|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY/);
  });
});
