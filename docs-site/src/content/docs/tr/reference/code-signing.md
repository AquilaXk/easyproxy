---
title: Windows kod imzalama
description: EasyProxy indirmelerinin güncel imza durumu, indirmenin nasıl doğrulanacağı ve planlanan SignPath kod imzalama ilkesi.
---

EasyProxy yayın dosyaları şu anda imzasızdır. Windows dosyalarında (bağımsız `epx.exe` ve
`EasyProxy-<version>-windows-x64.msi` masaüstü yükleyicisi) Authenticode imzası yoktur; macOS uygulaması
ise Apple Developer ID ile imzalı ve noter onaylı değildir. [SignPath Foundation](https://signpath.org)
üzerinden Windows imzalama ve macOS noter onayı planlanıyor.

## Şu anda ne göreceksiniz

- **Windows:** SmartScreen bir kez onay isteyebilir (**Ek bilgi → Yine de çalıştır**).
- **macOS:** Gatekeeper ilk açılışı engeller. **Sistem Ayarları → Gizlilik ve Güvenlik** bölümünü açıp
  EasyProxy yanındaki **Yine de Aç** düğmesine tıklayın ya da bir kez
  `xattr -dr com.apple.quarantine /Applications/EasyProxy.app` çalıştırın.
- **Doğrulama yine de çalışır:** yayın sayfasında her dosyanın yanında bir `.sha256` bulunur; masaüstü
  güncelleyici de güncellemeyi kurmadan önce minisign imzasını (`.msi.sig`, `latest.json`) denetler.

## İmzalama neden planlanıyor

İmza, Windows'a, SmartScreen'e ve antivirüs ürünlerine dosyayı kimin yayımladığını ve derlemeden
sonra değiştirilmediğini bildirir. [#7207](https://github.com/AquilaXk/easyproxy/issues/7207) gibi imzasız dosyalardan kaynaklanan yanlış
alarmları azaltabilir. SmartScreen'in kabul edeceğini garanti etmez ve dosyanın güvenli olduğunu
kanıtlamaz: [Microsoft](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation) yeni imzalanan dosyaların da itibar uyarısı tetikleyebileceğini açıklar.

## Kod imzalama ilkesi

<!-- The SignPath attribution ("Free code signing provided by SignPath.io, certificate by SignPath Foundation") must return here once SignPath signing is live. -->

Bu ilke, SignPath imzalama devreye girdiğinde geçerli olacak. O zamana kadar hiçbir yayın dosyası imzalı değildir.

- Kod katkısı yapanlar ve inceleyenler: [AquilaXk](https://github.com/AquilaXk)
- Onaylayanlar: [AquilaXk](https://github.com/AquilaXk)

Sertifika kullanılmadan önce her yayın imzalama isteği SignPath'te elle onaylanacak.
Yalnızca bu deponun kaynaklarından GitHub Actions ile derlenen dosyalar imzalanacak.
Önceden derlenmiş keyring eklentileri gibi sürüme eklenen üçüncü taraf dosyaları
özgün hallerini korur; SignPath Foundation ilkesi bunların proje sertifikasıyla
imzalanmasını yasaklar.

### Gizlilik

easyproxy, yalnızca kuran veya çalıştıran kişi kontrol panelinde ya da etkileşimli bir CLI isteminde bildirimi gördükten ve reddetmedikten sonra `telemetry.easyproxy.me` adresine günde bir kez anonim kullanım özeti (her gün değişen bir kurulum karması, sürüm, sürüm kanalı, platform, kurulum kanalı, sağlayıcı türü, kaba model ailesi, etkin dakikalar ve istek, jeton ve hata sayaçları; istemler, model çıktıları, anahtarlar, hesaplar, ana bilgisayar adları veya dosya yolları asla gönderilmez) gönderir. Bu özellik bu bildirimde, Windows yükleyicisinde (varsayılan olarak işaretli "Send anonymous usage statistics" onay kutusu), Proxy ayrıntılarında veya `epx telemetry disable`, `EPX_TELEMETRY=0` ya da `DO_NOT_TRACK=1` ile kapatılabilir. Bu anonim verilerin yalnızca proje genelindeki toplamları herkese açıktır. Ayrı bir herkese açık sıralama profili, siz kendiniz bağlamadıkça (pano Ana ekranı veya epx telemetry profile connect) kapalıdır; yalnızca seçtiğiniz kullanıcı adını, görünen adı ve rengi ile günlük istek, jeton ve model ailesi toplamlarınızı paylaşır, anonim telemetri kimliğinizi asla paylaşmaz ve bağlantıyı kesmek profili siler. Bunun dışındaki tüm veriler yalnızca yapılandırdığınız sağlayıcılara ve hizmetlere gider. Yeni sürümleri kontrol etmek için GitHub ve npm kayıt deposundan yayın meta verilerini de okur; bu sürüm kontrolleri istemlerinizi veya kimlik bilgilerinizi taşımaz. Bkz. [Telemetri ve Gizlilik](/tr/guides/telemetry/).

## İndirmeyi doğrulama

Şimdilik her dosyanın SHA-256 değerini yayın sayfasında yanındaki `.sha256` ile karşılaştırın
(PowerShell'de `Get-FileHash <file> -Algorithm SHA256`). Windows imzalama devreye girdiğinde imzayı da
denetleyebilirsiniz:

```powershell
Get-AuthenticodeSignature .\EasyProxy-<version>-windows-x64.msi | Format-List Status, SignerCertificate
Get-AuthenticodeSignature .\epx.exe | Format-List Status, SignerCertificate
```

İmzalı sürüm `Status : Valid` ve konusunda `SignPath Foundation` bulunan bir
imzalayan sertifikası gösterir. Aynı bilgi Dosya Gezgini'nde **Özellikler → Dijital
İmzalar** altındadır.

## İmzalanan dosyalar

SignPath imzalama devreye girdiğinde imzalanması planlanan dosyalar şunlardır.

| Dosya | İmzalanan içerik |
| --- | --- |
| `epx-<version>-bun-windows-x64.zip` | Arşivdeki `epx.exe`. ZIP ve `.sha256`, imzalı dosyadan oluşturulur. |
| `EasyProxy-<version>-windows-x64.msi` | Yükleyici ve kurduğu tüm `.exe` dosyaları: masaüstü uygulaması ile paketlenmiş `epx.exe`. |

Masaüstü güncelleyici imzası (`.msi.sig`) ve `latest.json`, imzalı yükleyiciden
üretilir; uygulama içi güncellemeler yayın sayfasındaki aynı baytları kurar.

Her yayın sayfası **Code signing** başlığı altında o yayının Windows dosyalarının
gerçekten imzalanıp imzalanmadığını belirtir. Bu bilgi, yayın çalıştırmasının her dosya
için kaydettiği sonuçtan gelir: bir dosya yalnızca çalıştırma `release-signing` ilkesini
kullandıysa, doğrulanmış imzalı dosya imzasız dosyanın yerine geçtiyse ve kaydedilen
SHA-256 değeri yayında yayımlanan dosyanınkiyle eşleşiyorsa imzalı sayılır. Böyle bir
kaydı olmayan dosya, örneğin kaydı yayın işine ulaşmayan bir yeniden çalıştırmada yeniden
derlenmiş bir dosya, kaydedilmemiş olarak listelenir ve kod imzalı değil sayılır.
Çalıştırma hiçbir sonuç kaydetmediyse yayın, Windows dosyalarının kod imzalı olmadığını
belirtir. İlke bağlantısı her yayında yer alır.

## Proje bakımını yapanlar için

`.github/workflows/release.yml`, resmi
`signpath/github-action-submit-signing-request` eylemini kullanır. Bir gizli değer
ve üç depo değişkeni okur:

| Ad | Tür | Değer |
| --- | --- | --- |
| `SIGNPATH_API_TOKEN` | Gizli değer | SignPath CI kullanıcısının API tokenı |
| `SIGNPATH_ORGANIZATION_ID` | Değişken | SignPath kuruluş kimliği |
| `SIGNPATH_PROJECT_SLUG` | Değişken | `easyproxy` |
| `SIGNPATH_SIGNING_POLICY_SLUG` | Değişken | Şimdilik `test-signing`; sertifika verilince `release-signing` |

SignPath çıktı yapılandırmaları: `windows-standalone-zip` (ZIP kökünde tek
`epx.exe`) ve `windows-msi-zip` (ZIP kökünde tek `.msi`, iç dosyaları da imzalanır).

Eksik bir imzalama hesabı yayını engellemez; yarım yapılandırma engeller. İşleyiş yapılandırmaya bağlıdır:

| İlke | Deneme çalıştırması | Gerçek yayın |
| --- | --- | --- |
| Token yok | Bildirimle imzasız | Bildirimle imzasız |
| Token var, ancak bir değişken eksik veya değer hatalı | Uyarıyla imzasız | Yayın başarısız olur |
| Başka herhangi bir ilke slug'ı (yazım hatası) | Test sertifikasıyla imzalanır, yalnızca iş akışı çıktısı olarak tutulur | Yayın başarısız olur |
| `test-signing` | Test sertifikasıyla imzalanır, yalnızca iş akışı çıktısı olarak tutulur | Bildirimle imzasız; test sertifikası hiçbir zaman yayımlanmaz |
| `release-signing` | İmzalanır ve güvenilirliği doğrulanır | İmzalanır ve güvenilirliği doğrulanır |

İstek başarısız olur, zaman aşımına uğrar veya reddedilirse ya da doğrulama
başarısız olursa gerçek yayın başarısız olur; `release-signing` ayarlandıktan sonra
imzasız hiçbir şey yanlışlıkla yayımlanmaz. Deneme çalıştırması devam eder: test ilkesiyle
imzalanmış dosya yerine konamazsa uyarı kaydedilir ve özgün imzasız dosya kalır, başarısız bir
`release-signing` adımı da imzasız dosyayı deneme çıktılarında bırakır. MSI, varsa özgün
güncelleyici imzasını korur; bağımsız `epx.exe` dosyasının güncelleyici imzası yoktur.

**Üretim sertifikasına geçiş:** SignPath sertifikayı verince depo değişkeni
`SIGNPATH_SIGNING_POLICY_SLUG` değerini `release-signing` yapın
(Settings → Secrets and variables → Actions → Variables). İş akışını değiştirmek
gerekmez. Bundan sonra deneme çalıştırmaları dahil her yayın iki imzalama isteği
açar: bağımsız dosya ve yükleyici. Çalıştırma beklerken onaylayan kişi ikisini de
[app.signpath.io](https://app.signpath.io) üzerinde onaylamalıdır. İş akışı her
istek için en fazla bir saat bekler, sonra istek başarısız olur ve gerçek yayın da başarısız olur.

**Yayımlamadan test etme:** **Windows signing test** iş akışı
(`.github/workflows/windows-signing-test.yml`, yalnızca elle başlatılır, girdi
almaz) GitHub Windows çalıştırıcılarında `epx.exe` ve MSI derler. İkisini de
`test-signing` ile imzalar, imzaları doğrular ve test imzalı dosyaları kısa süreli
iş akışı çıktıları olarak saklar. Hiçbir şey yayımlamaz, yayın ilkesini kullanmaz.
