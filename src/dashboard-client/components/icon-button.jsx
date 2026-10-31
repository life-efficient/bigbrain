import React from 'react';

export function IconButton({ className = '', children, style, size, ...props }) {
  const ghostStyle = {
    appearance: 'none',
    WebkitAppearance: 'none',
    background: 'transparent',
    backgroundImage: 'none',
    border: 0,
    boxShadow: 'none',
  };
  return <button type="button" className={`icon-button-ghost ${className}`.trim()} style={{ ...(size === 'sm' ? { width: 24, height: 24, padding: 4, flexShrink: 0 } : {}), ...style, ...ghostStyle }} {...props}>{children}</button>;
}

