---
title: "Firma de código en Windows"
description: "Estado actual de la firma de las descargas de EasyProxy, cómo verificar una descarga y la política de firma con SignPath prevista."
---

Los archivos de las versiones de EasyProxy no están firmados por ahora. Los de Windows (el `epx.exe` independiente y el instalador de escritorio `EasyProxy-<version>-windows-x64.msi`) no tienen firma Authenticode, y la app de macOS no está firmada con un Apple Developer ID ni notarizada. Están previstas la firma en Windows mediante [SignPath Foundation](https://signpath.org) y la notarización en macOS.

## Qué verás por ahora

- **Windows:** SmartScreen puede pedir confirmación una vez (**Más información → Ejecutar de todas formas**).
- **macOS:** Gatekeeper bloquea el primer inicio. Abre **Ajustes del Sistema → Privacidad y seguridad**, pulsa **Abrir igualmente** junto a EasyProxy o ejecuta una vez `xattr -dr com.apple.quarantine /Applications/EasyProxy.app`.
- **La verificación sigue disponible:** cada archivo publicado tiene un `.sha256` a su lado en la página de versiones, y el actualizador de escritorio comprueba su firma minisign (`.msi.sig`, `latest.json`) antes de instalar una actualización.

## Por qué se prevé firmar

Un archivo firmado indica a Windows, SmartScreen y los antivirus quién lo publicó y que nadie lo modificó tras la compilación. Puede reducir los avisos y falsos positivos por binarios sin firma como el de [#7207](https://github.com/AquilaXk/easyproxy/issues/7207). No garantiza que SmartScreen lo acepte ni demuestra que el archivo sea seguro: [Microsoft explica](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation) que un binario recién firmado todavía puede mostrar avisos de reputación.

<a id="code-signing-policy"></a>

## Política de firma de código

<!-- The SignPath attribution ("Free code signing provided by SignPath.io, certificate by SignPath Foundation") must return here once SignPath signing is live. -->

Esta política se aplicará cuando la firma con SignPath esté activa. Hasta entonces, ningún archivo publicado está firmado.

- Personas que realizan commits y revisiones: [AquilaXk](https://github.com/AquilaXk).
- Aprobador: [AquilaXk](https://github.com/AquilaXk).

Cada solicitud de firma de una versión se aprobará manualmente en SignPath antes de usar el certificado. Solo se firmarán los binarios compilados desde el código de este repositorio mediante GitHub Actions. Los archivos de terceros incluidos, como los módulos de llavero precompilados, conservan su forma original: la política de SignPath Foundation prohíbe firmarlos con el certificado del proyecto.

<a id="privacy"></a>

### Privacidad

EasyProxy envía un resumen de uso anónimo diario (un hash de instalación por día que cambia a diario, la versión, el canal de publicación, la plataforma, el canal de instalación, el tipo de proveedor, la familia de modelo aproximada, los minutos activos y los recuentos de solicitudes, tokens y errores; nunca prompts, salidas de modelo, claves, cuentas, nombres de host ni rutas) a telemetry.easyproxy.me, y solo después de que la persona que lo instala u opera haya visto el aviso en el dashboard o en un prompt interactivo de la CLI y no lo haya rechazado. Se puede desactivar en ese aviso, en el instalador de Windows («Send anonymous usage statistics», marcado por defecto), en **Detalles del proxy**, o con `epx telemetry disable`, `EPX_TELEMETRY=0` o `DO_NOT_TRACK=1`. Solo son públicos los agregados de proyecto de estos datos anónimos. Un **perfil público** independiente para la clasificación está desactivado salvo que lo conectes personalmente (*Perfil público y clasificación* en Inicio, u `epx telemetry profile connect`); comparte únicamente un identificador, un nombre visible y un color elegidos, y tus totales diarios de solicitudes, tokens y familias de modelo, nunca tu ID de telemetría anónimo, y desconectarlo lo elimina. Todo lo demás va solo a los proveedores y servicios que configures. Para buscar versiones nuevas, EasyProxy también lee metadatos de publicaciones de GitHub y del registro npm, y esas comprobaciones de versión no llevan ninguno de tus prompts ni credenciales. Consulta [Telemetría y privacidad](/es/guides/telemetry/).

<a id="verifying-a-download"></a>

## Verificar una descarga

Por ahora, compara el SHA-256 de cada archivo con el `.sha256` que lo acompaña en la página de versiones (`Get-FileHash <file> -Algorithm SHA256` en PowerShell). Cuando la firma de Windows esté activa, también podrás comprobar la firma:

```powershell
Get-AuthenticodeSignature .\EasyProxy-<version>-windows-x64.msi | Format-List Status, SignerCertificate
Get-AuthenticodeSignature .\epx.exe | Format-List Status, SignerCertificate
```

Una versión firmada muestra `Status : Valid` y un certificado cuyo sujeto identifica a `SignPath Foundation`. En el Explorador puedes ver la misma información en **Propiedades → Firmas digitales**.

<a id="what-gets-signed"></a>

## Qué archivos se firman

Estos son los archivos que se firmarán cuando la firma con SignPath esté activa.

| Archivo | Contenido firmado |
|---|---|
| `epx-<version>-bun-windows-x64.zip` | El `epx.exe` del archivo. El ZIP y su `.sha256` se generan a partir del binario firmado. |
| `EasyProxy-<version>-windows-x64.msi` | El instalador y todos los `.exe` que instala, incluida la aplicación de escritorio y su `epx.exe`. |

La firma del actualizador de escritorio (`.msi.sig`) y `latest.json` se generan a partir del instalador firmado. Así, las actualizaciones dentro de la aplicación instalan los mismos bytes que ofrece la página de versiones.

Cada página de versión indica, en **Code signing**, si los archivos de Windows de esa versión se firmaron realmente. La indicación sale de lo que la ejecución de publicación registró para cada archivo: un archivo cuenta como firmado solo si la ejecución usó la política `release-signing`, el archivo firmado y verificado reemplazó al original sin firmar y el SHA-256 registrado coincide con el del archivo que publica la versión. Un archivo sin ese registro, por ejemplo uno que se volvió a generar en una nueva ejecución cuyo registro no llegó al paso de publicación, aparece como sin registro y se trata como no firmado. Si la ejecución no registró ningún resultado, la versión indica que sus archivos de Windows no están firmados. El enlace a la política aparece en todas las versiones.

<a id="for-maintainers"></a>

## Para mantenedores

El flujo de publicación (`.github/workflows/release.yml`) firma mediante la acción oficial `signpath/github-action-submit-signing-request`. Lee un secreto y tres variables del repositorio:

| Nombre | Tipo | Valor |
|---|---|---|
| `SIGNPATH_API_TOKEN` | Secreto | Token API del usuario de CI de SignPath |
| `SIGNPATH_ORGANIZATION_ID` | Variable | Identificador de la organización de SignPath |
| `SIGNPATH_PROJECT_SLUG` | Variable | `easyproxy` |
| `SIGNPATH_SIGNING_POLICY_SLUG` | Variable | `test-signing` actualmente; `release-signing` cuando se emita el certificado |

Las configuraciones de artefactos de SignPath son `windows-standalone-zip` (un `epx.exe` en la raíz del ZIP) y `windows-msi-zip` (un `.msi` en la raíz del ZIP, con firma profunda).

Que falte una cuenta de firma nunca bloquea una publicación, pero una configuración a medias sí. El resultado depende de la configuración:

| Política | Simulación | Publicación real |
|---|---|---|
| Sin token | Sin firma, con un aviso | Sin firma, con un aviso |
| Token con una variable ausente o un valor mal formado | Sin firma, con una advertencia | La publicación falla |
| Cualquier otro slug de política (una errata) | Firmado con el certificado de prueba y conservado solo como artefacto del workflow | La publicación falla |
| `test-signing` | Firmado con el certificado de prueba y conservado solo como artefacto del workflow | Sin firma, con un aviso; nunca se distribuye un certificado de prueba |
| `release-signing` | Firmado y verificado como confiable | Firmado y verificado como confiable |

Si la solicitud de firma falla, agota el tiempo o se rechaza, o si falla la verificación, una publicación real falla; con `release-signing` configurado no sale nada sin firma por descuido. Una simulación continúa: un archivo firmado con la política de prueba que no se puede sustituir registra una advertencia y se conserva el original sin firmar, y un paso `release-signing` fallido deja el archivo sin firmar en los artefactos de la simulación. El MSI conserva su firma original del actualizador cuando existe; el ejecutable independiente `epx.exe` no tiene firma del actualizador.

**Cambiar al certificado de producción.** Cuando SignPath lo emita, establece `SIGNPATH_SIGNING_POLICY_SLUG` en `release-signing` desde la configuración del repositorio (Settings → Secrets and variables → Actions → Variables). No hace falta modificar el workflow. Desde entonces, cada publicación, incluidas las simulaciones, abre dos solicitudes: una para el binario independiente y otra para el instalador. Un aprobador debe aceptar ambas en [app.signpath.io](https://app.signpath.io) mientras la ejecución espera. El flujo espera hasta una hora por solicitud; después la solicitud falla, y eso hace fallar una publicación real.

**Probar sin publicar.** El workflow **Windows signing test** (`.github/workflows/windows-signing-test.yml`, solo ejecución manual y sin parámetros) compila `epx.exe` y el MSI en servidores Windows de GitHub, firma ambos con `test-signing`, verifica las firmas y los conserva como artefactos de corta duración. No publica nada ni usa la política de publicación.
