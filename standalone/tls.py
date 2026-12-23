"""HTTPS is checked against the operating system's certificate store (Windows certificate
store, macOS keychain, the system certificates on Linux), so certificates the computer
trusts -- including a company proxy's -- work and nothing bundled goes stale."""
import ssl
import sys

ACTIVE = "python default"


def use_system_store():
    global ACTIVE
    try:
        import truststore
        truststore.inject_into_ssl()
        ACTIVE = "operating system certificate store"
    except Exception as error:  # the app still works with Python's own defaults
        ACTIVE = f"python default ({error.__class__.__name__}: {error})"
    return ACTIVE


def check(url="https://api.github.com/"):
    """Open one HTTPS connection and report; used by --check-tls."""
    from urllib.request import Request, urlopen
    try:
        with urlopen(Request(url, headers={"User-Agent": "Gripora-Updater"}), timeout=20) as response:
            print(f"TLS OK: {url} HTTP {response.status} via {ACTIVE}")
            return 0
    except Exception as error:
        # urllib wraps the handshake error in URLError; the certificate failure is its reason.
        reason = getattr(error, "reason", error)
        if isinstance(error, ssl.SSLError) or isinstance(reason, ssl.SSLError):
            print(f"TLS FAILED: {url}: {reason} via {ACTIVE}", file=sys.stderr)
            return 1
        print(f"TLS UNCHECKED: {url}: {error} via {ACTIVE}", file=sys.stderr)
        return 2
