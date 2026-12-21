using System.Formats.Tar;
using System.IO.Compression;

if (args.Length != 4 || !long.TryParse(args[2], out var byteLimit) || byteLimit <= 0 ||
    !int.TryParse(args[3], out var entryLimit) || entryLimit <= 0)
{
    Console.Error.WriteLine("Expected an archive, an empty destination, a byte limit and an entry limit.");
    return 2;
}

try
{
    ExtractArchive(args[0], args[1], byteLimit, entryLimit);
    return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}

static void ExtractArchive(string source, string destination, long byteLimit, int entryLimit)
{
    var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destination));
    if (!Directory.Exists(root) || (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0 ||
        Directory.EnumerateFileSystemEntries(root).Any())
    {
        throw new IOException("The extraction root must be an empty directory.");
    }

    var directoryPrefix = root + Path.DirectorySeparatorChar;
    var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { root };
    var invalidCharacters = Path.GetInvalidFileNameChars();
    long bytes = 0;
    int entries = 0;

    void EnsureDirectory(string directory)
    {
        if (directories.Add(directory))
        {
            Directory.CreateDirectory(directory);
        }
    }

    using var file = new ProgressFile(source);
    using var gzip = new GZipStream(file, CompressionMode.Decompress);
    using var reader = new TarReader(gzip);
    TarEntry? entry;
    while ((entry = reader.GetNextEntry()) is not null)
    {
        if (++entries > entryLimit || entry.Length < 0 || entry.Length > byteLimit - bytes)
        {
            throw new InvalidDataException("The archive exceeds the extraction budget.");
        }
        bytes += entry.Length;

        var name = entry.Name.TrimEnd('/');
        var parts = name.Split('/');
        if (parts.Any(part =>
            part.Length == 0 || part == "." || part == ".." ||
            part.IndexOfAny(invalidCharacters) >= 0 ||
            part.EndsWith('.') || part.EndsWith(' ') || IsWindowsDeviceName(part)))
        {
            throw new InvalidDataException("The archive contains an invalid Windows path.");
        }

        var target = Path.GetFullPath(Path.Combine(root, name));
        if (!target.StartsWith(directoryPrefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("The archive path leaves the extraction root.");
        }

        switch (entry.EntryType)
        {
            case TarEntryType.Directory:
                EnsureDirectory(target);
                break;
            case TarEntryType.RegularFile:
            case TarEntryType.V7RegularFile:
                EnsureDirectory(Path.GetDirectoryName(target)!);
                entry.ExtractToFile(target, overwrite: false);
                break;
            default:
                // Published Windows runtimes contain only regular files and directories.
                // Keep link handling outside this prototype until compatibility is verified.
                throw new InvalidDataException("The archive contains an unsupported entry type.");
        }
    }
}

static bool IsWindowsDeviceName(string pathSegment)
{
    var baseName = pathSegment.Split('.', 2)[0].TrimEnd(' ').ToUpperInvariant();
    if (baseName is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$")
    {
        return true;
    }
    return baseName.Length == 4 &&
        (baseName.StartsWith("COM", StringComparison.Ordinal) || baseName.StartsWith("LPT", StringComparison.Ordinal)) &&
        "0123456789¹²³".Contains(baseName[3]);
}

// Cap progress at 99 until the parent confirms successful extraction.
sealed class ProgressFile : FileStream
{
    private int previous;

    public ProgressFile(string path) : base(path, FileMode.Open, FileAccess.Read, FileShare.Read)
    {
        Console.WriteLine(0);
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        var read = base.Read(buffer, offset, count);
        ReportProgress();
        return read;
    }

    public override int Read(Span<byte> buffer)
    {
        var read = base.Read(buffer);
        ReportProgress();
        return read;
    }

    private void ReportProgress()
    {
        var progress = (int)Math.Min(99, Position * 100 / Length);
        if (progress > previous)
        {
            Console.WriteLine(progress);
            previous = progress;
        }
    }
}
