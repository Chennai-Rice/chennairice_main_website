import { useState } from 'react'
import usePageMeta from '../../shop/hooks/usePageMeta.js'
import TraderApp from './TraderApp.jsx'
import TeamSheet from './TeamSheet.jsx'
import { useTraderDemo } from './demoStore.js'
import './traders.css'

/* Trader delivery prototype (owner, 3 Dec 2026), localhost only: the trader's phone app and the team's live
   sheet on demo data. ?view=team opens the sheet; on a phone the trader app opens first. */
export default function TradersPage() {
  usePageMeta('Trader deliveries (demo) — Chennai Rice Industries', 'Staff only.', { noindex: true })
  const [view, setView] = useState(() => {
    const v = new URLSearchParams(window.location.search).get('view')
    return v === 'team' || v === 'trader' ? v : window.innerWidth >= 900 ? 'team' : 'trader'
  })
  const { actions } = useTraderDemo()
  return (
    <div className="traders-scope">
      <div className="tr-demo-bar">
        <span className="tr-demo-tag">Demo · sample data</span>
        <div className="tr-switch" role="tablist">
          <button type="button" role="tab" aria-selected={view === 'trader'} className={view === 'trader' ? 'is-on' : ''} onClick={() => setView('trader')}>📱 Trader app</button>
          <button type="button" role="tab" aria-selected={view === 'team'} className={view === 'team' ? 'is-on' : ''} onClick={() => setView('team')}>📊 Team sheet</button>
        </div>
        <button type="button" className="tr-link" onClick={actions.reset}>Reset</button>
      </div>
      {view === 'trader' ? <TraderApp /> : <TeamSheet />}
    </div>
  )
}
