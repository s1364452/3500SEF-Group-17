-- Runs once when the MySQL container is first created.
-- Creates the test database and lets the application user manage it.
CREATE DATABASE IF NOT EXISTS lms_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON lms_test.* TO 'lms'@'%';
FLUSH PRIVILEGES;
