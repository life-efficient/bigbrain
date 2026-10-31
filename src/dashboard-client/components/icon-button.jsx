import React from 'react';

export function IconButton({ className = '', children, style, ...props }) {
  const ghostStyle = {
    appearance: 'none',
    WebkitAppearance: 'none',
    background: 'transparent',
    backgroundImage: 'none',
    border: 0,
    boxShadow: 'none',
  };
  return <button type="button" className={`icon-button-ghost ${className}`.trim()} style={{ ...style, ...ghostStyle }} {...props}>{children}</button>;
}

