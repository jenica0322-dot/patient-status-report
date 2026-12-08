// app/components/layout/NavHeader.tsx
"use client";

import React, { useEffect, useRef } from "react";
import { Navbar, Container, Nav, Button } from "react-bootstrap";
import { List, PersonCircle, ClipboardHeart } from "react-bootstrap-icons";
import Link from "next/link";
import styles from "@/app/styles/NavHeader.module.css";
import { withSama } from "@/app/lib/honorific";

type NavHeaderProps = {
  employee_name: string;
  patient_name?: string | null;
  onMenuClick: () => void;
  isDesktop: boolean;
  isSidebarExpanded: boolean;
  reserveInstallButtonSpace?: boolean;
};

const NavHeader: React.FC<NavHeaderProps> = ({
  employee_name,
  patient_name,
  onMenuClick,
  isDesktop,
  isSidebarExpanded,
  reserveInstallButtonSpace,
}) => {
  const collapsedWidth = 88; // must match .sidebarCollapsed in SideBar.module.css
  const expandedWidth = 220;

  const navRef = useRef<HTMLElement>(null);

  // Header height varies with content (patient badge, wrapped brand text on
  // narrow phones, etc.), so measure it live instead of guessing a fixed
  // offset — the content wrapper reads this via the --header-h CSS var.
  useEffect(() => {
    const el = navRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const applyHeight = () => {
      document.documentElement.style.setProperty(
        "--header-h",
        `${Math.ceil(el.getBoundingClientRect().height)}px`
      );
    };

    const observer = new ResizeObserver(applyHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isDesktop, patient_name, reserveInstallButtonSpace]);

  const headerStyle: React.CSSProperties = isDesktop
    ? {
        marginLeft: isSidebarExpanded ? expandedWidth : collapsedWidth,
        width: `calc(100% - ${isSidebarExpanded ? expandedWidth : collapsedWidth}px)`,
        transition: "margin-left 0.3s ease-in-out, width 0.3s ease-in-out",
        left: 0,
      }
    : {
        marginLeft: 0,
        width: "100%",
      };

  return (
    <Navbar
      ref={navRef}
      expand="lg"
      className={styles.appHeader}
      fixed="top"
      style={headerStyle}
    >
      <Container
        fluid
        className={reserveInstallButtonSpace ? styles.reserveInstallSpace : ""}
      >
        <Button
          variant="outline-secondary"
          className={`d-md-none me-2 ${styles.menuButton}`}
          onClick={onMenuClick}
          aria-label="メニューを開く"
        >
          <List size={24} />
        </Button>

        <Navbar.Brand as={Link} href="/" className={styles.headerBrand}>
          <span className={styles.brandIcon}>
            <ClipboardHeart size={18} />
          </span>
          <span className={styles.headerTitle}>状況記録表兼報告書</span>
          {patient_name && (
            <span className={styles.patientBadge}>{withSama(patient_name)}</span>
          )}
        </Navbar.Brand>

        <Nav className="ms-auto d-flex">
          <div className={styles.welcomeContainer}>
            <PersonCircle size={16} className={styles.welcomeIcon} />
            <span className={`${styles.welcomeText} d-none d-md-inline`}>
              ようこそ, {employee_name}さん
            </span>
            <span className={`${styles.welcomeText} d-md-none`}>
              {employee_name}さん
            </span>
          </div>
        </Nav>
      </Container>
    </Navbar>
  );
};

export default NavHeader;
