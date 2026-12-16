' ============================================================================
' wb-statbar - login guard (installed into shell:startup)
' setup.mjs replaces the __PLACEHOLDER__ tokens with absolute paths.
' ASCII only on purpose: WSH reads .vbs as ANSI when there is no BOM.
' ============================================================================
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run """__NODE__"" --disable-warning=ExperimentalWarning ""__APP__"" --daemon --port __CDP_PORT__ --api-port __API_PORT__ --wb-home ""__WB_HOME__""", 0, False
WScript.Quit 0
