using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentControlCenter.Desktop;

/// <summary>Window bounds (normal state) and maximized flag, persisted in desktop.json.</summary>
internal sealed record WindowPlacement(int X, int Y, int Width, int Height, bool Maximized)
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    [JsonIgnore]
    public Rectangle Bounds => new(X, Y, Width, Height);

    // A monitor may have been unplugged since the last run: require a reachable piece of the title bar.
    [JsonIgnore]
    public bool IsOnScreen
    {
        get
        {
            var titleBar = new Rectangle(X, Y, Width, 32);
            return Screen.AllScreens.Any(screen =>
            {
                Rectangle visible = Rectangle.Intersect(screen.WorkingArea, titleBar);
                return visible.Width >= 100 && visible.Height >= 16;
            });
        }
    }

    public static WindowPlacement? Load(string path)
    {
        try
        {
            return JsonSerializer.Deserialize<WindowPlacement>(File.ReadAllText(path), JsonOptions);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    public void Save(string path)
    {
        try
        {
            File.WriteAllText(path, JsonSerializer.Serialize(this, JsonOptions));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Losing the window position is not worth bothering the user about.
        }
    }
}
