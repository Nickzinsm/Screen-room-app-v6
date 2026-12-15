@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Instalando dependencias...
  call npm install
)
start "Screen Room" http://localhost:3000
npm start
pause
