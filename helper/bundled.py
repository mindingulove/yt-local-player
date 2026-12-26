"""Entry point for the self-contained Safari helper."""
import sys

if __name__ == "__main__":
    if sys.argv[1:2] == ["--yt-dlp"]:
        from yt_dlp import main
        main(sys.argv[2:])
    else:
        from server import serve
        serve()
