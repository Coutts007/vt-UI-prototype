import { useEffect } from 'react';

/** D56: there is no printed sheet to get any more, so the old address goes straight on to set-up. */
export const SheetGuideView: React.FC<{ onNavigate: (path: string) => void }> = ({ onNavigate }) => {
  useEffect(() => onNavigate('/setup'), [onNavigate]);
  return null;
};
