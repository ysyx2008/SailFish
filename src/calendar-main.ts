import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'
import CalendarWindowView from './views/CalendarWindowView.vue'
import { useConfigStore } from './stores/config'
import i18n, { setLocale } from './i18n'
import './styles/main.css'

const app = createApp(CalendarWindowView)
const pinia = createPinia()

app.use(pinia)
app.use(i18n)

const configStore = useConfigStore()

document.documentElement.setAttribute('data-ui-theme', configStore.effectiveUiTheme)

app.mount('#app')
void initConfig()

async function initConfig(): Promise<void> {
  await configStore.loadConfig()

  document.documentElement.setAttribute('data-ui-theme', configStore.effectiveUiTheme)
  document.body.setAttribute('data-ui-theme', configStore.effectiveUiTheme)

  setLocale(configStore.language)
  document.title = i18n.global.t('calendarPanel.title')

  watch(() => configStore.effectiveUiTheme, (theme) => {
    document.documentElement.setAttribute('data-ui-theme', theme)
    document.body.setAttribute('data-ui-theme', theme)
  })

  watch(() => configStore.language, (newLang) => {
    setLocale(newLang)
    document.title = i18n.global.t('calendarPanel.title')
  })
}
