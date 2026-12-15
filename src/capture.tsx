import ReactDOM from 'react-dom/client';

import { PricingDialog } from '@/features/billing/PricingDialog';

import './index.css';

const trialEligible = new URLSearchParams(window.location.search).get('trial') === '1';

ReactDOM.createRoot(document.getElementById('root')!).render(
    <PricingDialog currentTier="free" trialEligible={trialEligible} onClose={() => {}} />,
);
