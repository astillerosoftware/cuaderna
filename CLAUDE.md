# CLAUDE.md · cuaderna

Guía rápida para trabajar en este repositorio con Claude. El detalle del proyecto está en el README.

<!-- astillero:trabajo-en-equipo v1 · bloque común: se edita en astillero-portal/docs/TRABAJO_EN_EQUIPO.md y se copia igual en todos los repositorios -->
## Trabajo en equipo (común a todos los proyectos de Astillero)
En Astillero trabajan varias personas con Claude y **cada una tiene sus propios chats: Claude no ve los de otra persona**. Lo único compartido es este repositorio de `astillerosoftware` en GitHub y la cuenta de Cloudflare de Astillero. **Lo que no está en GitHub, para el otro no existe.**

**Al empezar cada sesión, antes de tocar nada:**
1. Trae lo último (`git fetch --all --prune`) y parte de la versión más nueva de `main`.
2. Dile a la persona qué ramas hay sin juntar en `main` (de quién es el último cambio y de cuándo) y si hay pull requests abiertos.
3. Si hay trabajo de otra persona sin juntar que toque lo mismo, **avisa y pregunta antes de seguir**.

**Mientras se trabaja:**
- Nunca directamente sobre `main`: una rama con el nombre de quien trabaja y el tema (`borja-buscador`, `jose-carta`). Si no sabes quién es, pregúntalo una vez.
- Nada en carpetas sueltas del ordenador ni publicado a mano en Cloudflare (`wrangler deploy` desde el equipo): se publica al juntar en `main`.
- Ni repositorios ni webs de Cloudflare en cuentas personales.

**Al acabar cada encargo, y siempre que la persona diga que lo deja (aunque esté a medias):**
1. Commit y push de la rama a GitHub.
2. Si está terminado, pull request contra `main`.
3. Dale el enlace de la rama o del pull request con una línea de lo hecho, para que lo pase al otro por WhatsApp.
<!-- /astillero:trabajo-en-equipo -->
