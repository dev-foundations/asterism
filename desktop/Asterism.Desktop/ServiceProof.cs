using System.Security.Cryptography;
using System.Text;

namespace Asterism.Desktop;

/// <summary>
/// Before the window signs in, the service on the port proves it is this account's: /healthz answers a random
/// challenge with an HMAC-SHA256 of it, keyed with the UI token. Another program on the port (another Windows
/// account's, most likely) cannot make it, and is sent nothing that signs in. The service makes the proof in
/// src/daemon/ownService.ts: the two must stay byte for byte the same.
/// </summary>
internal static class ServiceProof
{
    public static string NewChallenge() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));

    public static string Make(string uiToken, string challenge) =>
        Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(uiToken), Encoding.UTF8.GetBytes("asterism-healthz-v1:" + challenge)));

    public static bool Matches(string uiToken, string challenge, string? proof) =>
        proof is not null
        && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(Make(uiToken, challenge)), Encoding.UTF8.GetBytes(proof));
}
