# Mapa Wi-Fi — mapeamento de sinal para os manobristas

App Android que funciona em duas etapas:

1. **Área**: você percorre os caminhos que os manobristas fazem (portaria, balança, docas, vagas de carreta) e o app grava as rotas pelo GPS. Também dá para marcar pontos de referência ("Doca 12", "Balança").
2. **Sinal**: você percorre as mesmas rotas medindo o Wi-Fi. A cada leitura (1 por segundo, por padrão) o app grava **posição GPS + RSSI (dBm) + qual AP (BSSID) + banda + velocidade do link + ping**. Uma barra mostra quanto das rotas já foi medido, e os trechos que faltam aparecem em cinza tracejado.
3. **Análise**: mapa de calor em grade (2 a 20 m), com 4 visões: **Média**, **Pior**, **Por AP** (qual antena atende cada trecho) e **Latência**. Também mostra:
   - **Zonas críticas** ranqueadas, com área aproximada e o ponto de referência mais próximo ("Perto da Balança · ~600 m²").
   - **Trocas de AP** (losangos brancos) e **quedas de conexão** (bolinhas roxas), no lugar onde aconteceram.
   - **Posição aproximada de cada AP**, estimada pelos pontos onde o sinal dele foi mais forte.
   - Resumo: % do tempo com sinal bom, aceitável, ruim e sem conexão, ping mediano, perda de ping e cobertura das rotas.

## Como compilar (Codemagic)

O projeto já vem com o `codemagic.yaml`:

1. Suba a pasta `MapaWifi` para um repositório no GitHub (ex.: `Adrianhenrrique/mapa-wifi`).
2. No Codemagic: **Add application → selecione o repo → codemagic.yaml**.
3. Rode o workflow **"Mapa Wi-Fi - APK"**. O APK fica nos artefatos (`app-release.apk`, já assinado com chave de debug, dá para instalar direto).

Se der erro de build, me mande o log. Também tem um `.github/workflows/build.yml` para quando o GitHub Actions voltar a funcionar. No Android Studio é só abrir a pasta e dar *Run*.

Stack: Kotlin (Activity + WebView) e interface em HTML/JS com Leaflet embutido. A interface fica em `app/src/main/assets/www/`. Android 8.0 ou superior.

## Como usar em campo

1. Abra o app, permita **localização** e deixe a **localização do aparelho ligada**. Sem ela o Android não informa o BSSID nem o GPS.
2. Etapa **1 · Área**: toque em **Gravar rota** e faça os caminhos. Pode gravar várias rotas (uma por circuito). Use **Marcar ponto** nos locais importantes.
3. Etapa **2 · Sinal**: toque em **Medir sinal** e repita os caminhos. A tela fica ligada sozinha durante a gravação. **Não bloqueie a tela**, porque o Android corta o GPS de apps em segundo plano.
   - O **📡 APs aqui** mostra na hora quais antenas da rede o aparelho enxerga naquele ponto e com quanto sinal.
   - Se cair a conexão, o aparelho vibra.
4. Etapa **3 · Análise**: veja as zonas críticas e toque nelas para ir ao local. Toque no nome de um AP para renomear (ex.: "AP Portaria").
5. **Dados → Exportar**: o `.json` leva o projeto inteiro e o `.csv` leva as leituras (abre no Excel, separado por `;`). Sai pelo menu Compartilhar (WhatsApp, e-mail, Drive).

**Vários aparelhos:** cada coletor/celular mede e exporta o seu `.json`. Em um deles (ou no PC), use **Importar** e escolha "juntar": as medições se somam no mesmo mapa.

## Modo interno (câmera) — para dentro do galpão

Dentro do galpão o GPS não funciona. Nesse caso use o botão **📷 Câmera (interno)**, nas abas Área ou Sinal. O app usa o **ARCore** do Google, que acompanha o seu deslocamento pela câmera e pelos sensores do celular.

1. Toque em **📷 Câmera (interno)**. Na primeira vez, o Android pede a câmera e pode pedir para instalar o **"Google Play Services para RA"** (gratuito).
2. **Calibração 1/2:** toque no mapa exatamente onde você está, ou num 📍 ponto de referência.
3. **Calibração 2/2:** ande **10 m ou mais em linha reta** e toque de novo onde está. Com isso o app descobre para que lado o mapa está virado.
4. Grave a rota ou meça o sinal normalmente. Segure o celular apontado **para a frente**, não para o chão.
5. Sempre que passar por um ponto conhecido (porta da câmara, coluna, doca), toque em **📍 Corrigir posição** e depois no mapa. O erro acumulado é redistribuído em tudo o que foi gravado desde a correção anterior.

Dicas:
- **Celular compatível com ARCore:** a maioria dos intermediários e topo de linha é. Coletores industriais geralmente não são. Se não for, o app avisa.
- **A câmera precisa ver detalhes:** prateleiras, paletes, colunas. Parede ou chão liso, pouca luz e movimento brusco fazem o rastreio se perder. O app avisa quando isso acontece.
- **Corrija a cada 50–60 m mais ou menos.** O erro acumula com a distância.
- **Imagem de satélite mostra o telhado.** Para tocar com mais precisão, marque os pontos de referência (📍) na porta do galpão e nas entradas e use esses pontos nas correções.

## Ver no PC (para apresentar ao TI/chefia)

Abra `visualizador-pc/index.html` no navegador e use **Dados → Importar .json**. O botão **Gerar dados de exemplo** mostra como fica um pátio simulado. No PC o sinal ao vivo é sempre simulado, porque o navegador não consegue ler o Wi-Fi.

## Limites (vale saber antes de tirar conclusões)

- **Meça com o mesmo tipo de aparelho que os manobristas usam.** Cada rádio/antena lê o RSSI de um jeito. Diferenças de 5 a 10 dB entre modelos são normais. Se eles usam coletor Android (ex.: Urovo), instale o APK em um coletor.
- **GPS só funciona bem a céu aberto.** Dentro do galpão, use o modo câmera. No modo GPS, o app ignora a posição estimada pela rede e não grava leituras com precisão pior que o limite (padrão 25 m). O canto superior mostra quantos satélites estão em uso.
- **Varredura de APs:** a partir do Android 9 o sistema limita a 4 varreduras a cada 2 minutos. Para liberar mais: *Opções do desenvolvedor → desativar "Limitação de busca por Wi-Fi"*. A leitura do AP conectado (RSSI, BSSID) não tem esse limite.
- **Posição do AP é estimativa**, porque ela vem dos lugares por onde você passou. Se o AP fica longe das rotas, a marca aparece no ponto da rota mais perto dele.
- **Limites padrão:** bom ≥ −67 dBm (referência comum para voz/tempo real) e aceitável ≥ −75 dBm. Dá para mudar em **Dados → Configurações**.
- **Ping:** por padrão vai para o roteador (gateway). Se puder, coloque o IP do servidor que o sistema dos manobristas usa. Assim a latência medida é a que eles realmente sentem.

## Estrutura

```
MapaWifi/
├─ codemagic.yaml                  build no Codemagic
├─ app/src/main/java/.../
│  ├─ MainActivity.kt              WebView, permissões, importar arquivo
│  ├─ SensorHub.kt                 GPS, Wi-Fi (RSSI/BSSID), varredura e ping
│  ├─ ArTracker.kt                 modo interno: ARCore (câmera) → posição em metros
│  └─ WifiBridge.kt                ponte JS ⇄ Android (salvar, exportar, etc.)
└─ app/src/main/assets/www/
   ├─ index.html / styles.css
   ├─ app.js                       rotas, medição, análise e mapa
   ├─ sim.js                       simulador (só no PC)
   └─ vendor/leaflet/              mapa (offline)
```

O fundo do mapa (satélite ou ruas) precisa de internet. Sem internet, as rotas e o mapa de calor aparecem do mesmo jeito, só que sem a imagem por baixo.
