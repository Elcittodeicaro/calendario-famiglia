# Calendario di famiglia

Web app privata (installabile su iPhone) per condividere gli impegni di famiglia.

- `public/` – l'app (una sola pagina, funziona anche offline con gli ultimi dati)
- `netlify/functions/api.mts` – API protetta dal codice famiglia
- `netlify/functions/ics.mts` – feed `/calendario.ics?k=CODICE` per iscriversi dal Calendario dell'iPhone (sola lettura, con ripetizioni e avvisi)
- `netlify/functions/reminders.mts` – ogni 5 minuti invia i promemoria a chi li ha attivati
- `netlify/functions/mcp.mts` – server MCP per Claude (connettore personalizzato): impegni, liste, messaggi, scontrini
- `netlify/lib/shared.mts` – codice comune (ripetizioni, fusi orari, invio notifiche)
- `netlify/lib/data.mts` – regole dei dati condivise da API e MCP (validazione, chiavi, scontrini e abitudini di spesa)
- Claude: chiave `MCP_TOKEN` nelle variabili d'ambiente; indirizzo `https://<sito>/mcp/<MCP_TOKEN>` (lo copia l'app da Impostazioni › Collega a Claude).
- Notifiche: chiavi `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY` nelle variabili d'ambiente di Netlify.
- I dati stanno in Netlify Blobs (store `calendario`), non in questo repository.
- Il codice d'accesso è la variabile d'ambiente `FAMILY_CODE` su Netlify.
  Per cambiarlo: modifica la variabile e ripubblica; poi rientrate col nuovo codice.
