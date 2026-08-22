@echo off
REM ---------------------------------------------------------------------------
REM Reparar impresion - Mi Tienda POS
REM
REM Para dejar en el escritorio de la PC del mostrador. Cuando deja de salir el
REM ticket, el encargado lo ejecuta con doble clic y no hace falta que llamemos
REM ni que entremos por AnyDesk.
REM
REM Que arregla: la carpeta del host nativo desaparecida (Chrome tira
REM "Specified native messaging host not found"). Es la falla recurrente de Lo
REM Del Cholo desde julio 2026.
REM
REM NO pide permisos de administrador A PROPOSITO: el MSI se instala por
REM usuario (HKCU + LOCALAPPDATA). Ejecutado como admin lo instalaria en el
REM perfil del administrador y la extension de Chrome del cajero seguiria sin
REM encontrarlo. Si alguien lo corre con "Ejecutar como administrador", el
REM chequeo del final lo detecta y avisa.
REM
REM Sin tildes ni ene: la consola de Windows usa codepage 850 y los mangea.
REM ---------------------------------------------------------------------------

title Reparar impresion - Mi Tienda
setlocal

set "MARCA=Mi Tienda"
set "CARPETA=MiTiendaPrint"
set "EXE=mitienda-print.exe"
set "URL=https://mitiendapos.com.ar/api/print_extension_download?platform=win"
set "MSI=%TEMP%\MiTiendaPrintAgent.msi"

echo.
echo  ============================================
echo   Reparar impresion - %MARCA%
echo  ============================================
echo.
echo  Esto reinstala el programa que conecta el
echo  navegador con la impresora. Tarda menos de
echo  un minuto. No cierres esta ventana.
echo.

echo  [1/4] Cerrando el programa de impresion...
taskkill /F /IM %EXE% >nul 2>&1

echo  [2/4] Descargando el instalador...
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest '%URL%' -OutFile '%MSI%' -UseBasicParsing" >nul 2>&1

if not exist "%MSI%" goto :sinInternet

REM Si no hay internet o el server devuelve una pagina de error, baja un HTML
REM de pocos KB en vez del instalador. Sin este chequeo, msiexec falla con un
REM error que no le dice nada a nadie.
for %%A in ("%MSI%") do set TAM=%%~zA
if %TAM% LSS 1000000 goto :sinInternet

echo  [3/4] Instalando...
start /wait msiexec.exe /i "%MSI%" /qb

echo  [4/4] Verificando...
if not exist "%LOCALAPPDATA%\%CARPETA%\%EXE%" goto :fallo

echo.
echo  ============================================
echo   LISTO
echo  ============================================
echo.
echo  Ahora abri Chrome, toca el icono de
echo  %MARCA% Print arriba a la derecha y
echo  proba "Imprimir prueba".
echo.
echo  No hace falta volver a vincular: el codigo
echo  de vinculacion sigue guardado.
echo.
goto :fin

:sinInternet
echo.
echo  ============================================
echo   NO SE PUDO DESCARGAR
echo  ============================================
echo.
echo  Revisa que la PC tenga internet y volve a
echo  intentar. Si sigue igual, avisanos.
echo.
goto :fin

:fallo
echo.
echo  ============================================
echo   NO QUEDO INSTALADO
echo  ============================================
echo.
echo  Puede ser que hayas ejecutado este archivo
echo  como administrador. Cerra esta ventana y
echo  abrilo con doble clic normal, sin "Ejecutar
echo  como administrador".
echo.
echo  Si ya lo hiciste asi, avisanos.
echo.

:fin
echo  Presiona una tecla para cerrar.
pause >nul
endlocal
