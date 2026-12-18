# live-banner Specification

## Purpose
TBD - created by archiving change add-live-banner. Update Purpose after archive.
## Requirements
### Requirement: Banner de emisión en vivo
El sitio SHALL mostrar un banner con enlace a la radio en todas las páginas, con el
horario de emisión (jueves 19:00 UTC-3) visible sin JavaScript.

#### Scenario: Sin JavaScript
- **GIVEN** un visitante con JavaScript deshabilitado
- **WHEN** carga cualquier página
- **THEN** el banner muestra el texto estático con el horario (jueves 19:00, UTC-3)
- **AND** el banner enlaza a https://suipacha.gob.ar/radio/

### Requirement: Hora local del visitante
Con JavaScript, el banner SHALL mostrar la próxima emisión convertida a la zona
horaria local del visitante, sin offsets hardcodeados.

#### Scenario: Zona horaria con DST
- **GIVEN** un visitante en una zona con horario de verano
- **WHEN** el banner calcula la próxima emisión
- **THEN** la hora mostrada refleja el offset DST vigente en la fecha de emisión
  (vía Intl.DateTimeFormat, no aritmética manual)

#### Scenario: Refresco
- **GIVEN** la página abierta por más de un minuto
- **WHEN** cruza el momento de inicio o fin de la ventana en vivo
- **THEN** el banner actualiza su estado sin recargar la página

### Requirement: Pausa por receso
El banner SHALL soportar un estado de pausa (toggle `PAUSA` en `live-schedule.js`)
para los períodos sin emisiones — por ejemplo, el receso de fin de año.

#### Scenario: Sin JavaScript durante la pausa
- **GIVEN** `PAUSA.activa === true` en `live-schedule.js`
- **WHEN** un visitante sin JavaScript carga cualquier página
- **THEN** el banner muestra el mensaje de pausa (fiestas) sin horario de emisión
- **AND** el enlace del banner apunta a `/episodios/`

#### Scenario: Con JavaScript durante la pausa
- **GIVEN** `PAUSA.activa === true`
- **WHEN** se carga la página en cualquier día u hora
- **THEN** el banner muestra `data-state="pausa"` con el mensaje de `PAUSA.mensaje`
- **AND** nunca muestra "Próxima emisión" ni el estado "en vivo"
- **AND** el CTA del banner es "Escuchar episodios" con enlace a `/episodios/`

### Requirement: Estado en vivo
El banner SHALL indicar cuando el programa está al aire (jueves 22:00–23:00 UTC).

#### Scenario: Al aire
- **GIVEN** jueves 22:30 UTC
- **WHEN** se carga la página
- **THEN** el banner muestra estado "en vivo" con enlace directo a la radio

#### Scenario: Fuera de aire
- **GIVEN** cualquier momento fuera de la ventana
- **WHEN** se carga la página
- **THEN** el banner muestra la próxima emisión en hora local del visitante

#### Scenario: Movimiento reducido
- **GIVEN** `prefers-reduced-motion: reduce`
- **THEN** el indicador de "en vivo" no anima

