/* Replacement for Microsoft's WinG (WING32.DLL), which modern Windows no longer ships.
   WinG was a thin fast-blit layer; every call maps onto plain GDI. */
#include <windows.h>
HDC WINAPI WinGCreateDC(void) { return CreateCompatibleDC(NULL); }
BOOL WINAPI WinGRecommendDIBFormat(BITMAPINFO *bmi) {
    if (!bmi) return FALSE;
    bmi->bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi->bmiHeader.biWidth = 320; bmi->bmiHeader.biHeight = 1;
    bmi->bmiHeader.biPlanes = 1; bmi->bmiHeader.biBitCount = 8;
    bmi->bmiHeader.biCompression = BI_RGB; bmi->bmiHeader.biSizeImage = 0;
    bmi->bmiHeader.biXPelsPerMeter = 0; bmi->bmiHeader.biYPelsPerMeter = 0;
    bmi->bmiHeader.biClrUsed = 0; bmi->bmiHeader.biClrImportant = 0;
    return TRUE;
}
HBITMAP WINAPI WinGCreateBitmap(HDC dc, const BITMAPINFO *bmi, void **bits) {
    return CreateDIBSection(dc, bmi, DIB_RGB_COLORS, bits, NULL, 0);
}
BOOL WINAPI WinGBitBlt(HDC d, int x, int y, int w, int h, HDC s, int sx, int sy) {
    return BitBlt(d, x, y, w, h, s, sx, sy, SRCCOPY);
}
BOOL WINAPI WinGStretchBlt(HDC d, int x, int y, int w, int h, HDC s, int sx, int sy, int sw, int sh) {
    int old = SetStretchBltMode(d, COLORONCOLOR);
    BOOL r = StretchBlt(d, x, y, w, h, s, sx, sy, sw, sh, SRCCOPY);
    SetStretchBltMode(d, old);
    return r;
}

/* The game refuses to start unless <system dir>\wing32.dll exists. We cannot (and should not)
   write into the real system folder, so point the game's GetSystemDirectoryA at its own folder. */
static UINT WINAPI MySysDir(LPSTR buf, UINT size) {
    char path[MAX_PATH]; UINT n = GetModuleFileNameA(NULL, path, MAX_PATH), i;
    while (n && path[n - 1] != '\\') n--;
    if (n) n--;
    if (n + 1 > size) return n + 1;
    path[n] = 0; lstrcpyA(buf, path); (void)i;
    return n;
}
/* The game only knows Windows 95 / NT 4.0 and warns about anything else: report NT 4.0. */
static DWORD WINAPI MyGetVersion(void) { return 0x05650004; }
static BOOL WINAPI MyGetVersionExA(OSVERSIONINFOA *v) {
    if (!v || v->dwOSVersionInfoSize < sizeof(OSVERSIONINFOA)) return FALSE;
    v->dwMajorVersion = 4; v->dwMinorVersion = 0; v->dwBuildNumber = 1381;
    v->dwPlatformId = VER_PLATFORM_WIN32_NT; lstrcpyA(v->szCSDVersion, "Service Pack 6");
    return TRUE;
}
static void HookImport(const char *dll, const char *fn, void *repl) {
    BYTE *base = (BYTE *)GetModuleHandleA(NULL);
    IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(base + ((IMAGE_DOS_HEADER *)base)->e_lfanew);
    DWORD rva = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].VirtualAddress;
    IMAGE_IMPORT_DESCRIPTOR *d;
    if (!rva) return;
    for (d = (IMAGE_IMPORT_DESCRIPTOR *)(base + rva); d->Name; d++) {
        IMAGE_THUNK_DATA *names, *iat;
        if (lstrcmpiA((char *)(base + d->Name), dll)) continue;
        names = (IMAGE_THUNK_DATA *)(base + (d->OriginalFirstThunk ? d->OriginalFirstThunk : d->FirstThunk));
        iat = (IMAGE_THUNK_DATA *)(base + d->FirstThunk);
        for (; names->u1.AddressOfData; names++, iat++) {
            DWORD old;
            if (names->u1.Ordinal & IMAGE_ORDINAL_FLAG) continue;
            if (lstrcmpA((char *)((IMAGE_IMPORT_BY_NAME *)(base + names->u1.AddressOfData))->Name, fn)) continue;
            VirtualProtect(&iat->u1.Function, sizeof(void *), PAGE_READWRITE, &old);
            iat->u1.Function = (DWORD_PTR)repl;
            VirtualProtect(&iat->u1.Function, sizeof(void *), old, &old);
        }
    }
}
BOOL WINAPI DllMain(HINSTANCE h, DWORD r, LPVOID p) {
    if (r == DLL_PROCESS_ATTACH) {
        HookImport("KERNEL32.dll", "GetSystemDirectoryA", MySysDir);
        HookImport("KERNEL32.dll", "GetVersion", MyGetVersion);
        HookImport("KERNEL32.dll", "GetVersionExA", MyGetVersionExA);
    }
    return TRUE;
}
